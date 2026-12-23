// Drawgate helper for macOS.
//
// Build:
//   swiftc -O -framework DiskArbitration -framework IOKit -framework IOBluetooth -o drawgate-helper drawgate-helper.swift
//
// The Drawgate service (running as root) starts this program and talks to it over
// pipes: one JSON object per line on stdin (commands), one JSON object per line on
// stdout (events). It registers with Disk Arbitration so that every mount of an
// external storage device (USB sticks, card readers, USB and Thunderbolt disks) must be
// approved here first. Internal disks, disk images and network volumes are never
// touched. When a key is missing from a disk's description we err on the side of
// leaving the disk alone.
//
// Commands (stdin):
//   {"cmd":"policy","block":true,"readOnly":false,"allow":[{"id":"usb:...","readOnly":false}]}
//   {"cmd":"list"}
//   {"cmd":"unmount","id":"usb:..."}
//   {"cmd":"mount","id":"usb:...","readOnly":true}
//   {"cmd":"bluetooth"}            asks for the Bluetooth power state
//   {"cmd":"bluetooth","on":false} sets it, then reports the state
//   {"cmd":"ping"}
//
// Events (stdout):
//   {"event":"ready"}
//   {"event":"disk","type":"appeared|disappeared|changed|blocked","id":..,"name":..,"bsd":..,"external":true,
//    "whole":bool,"mountable":bool,"mounted":bool,"readOnly":bool,"volume":bool}
//   {"event":"list","disks":[...same fields...]}
//   {"event":"bluetooth","on":bool}
//   {"event":"pong"}
//   {"event":"error","message":"..."}
//
// Targets macOS 12 or later, Swift 5.9.

import Foundation
import DiskArbitration
import IOKit

// Private IOBluetooth functions (the same ones the Bluetooth menu uses). Linked from IOBluetooth.framework.
@_silgen_name("IOBluetoothPreferenceGetControllerPowerState")
func IOBluetoothPreferenceGetControllerPowerState() -> Int32

@_silgen_name("IOBluetoothPreferenceSetControllerPowerState")
func IOBluetoothPreferenceSetControllerPowerState(_ state: Int32)

// MARK: - State

struct Policy {
    var block = false
    var readOnly = false
    // device id -> mount read-only?
    var allow: [String: Bool] = [:]
}

final class DiskInfo {
    let bsd: String
    var id = ""
    var name = ""
    var hasVolumeName = false
    var whole = false
    var mountable = false
    var mounted = false
    var readOnly = false
    var mountPoint: String? = nil

    init(bsd: String) {
        self.bsd = bsd
    }

    func json(_ type: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "id": id,
            "name": name,
            "bsd": bsd,
            "external": true,
            "whole": whole,
            "mountable": mountable,
            "mounted": mounted,
            "readOnly": readOnly,
            "volume": hasVolumeName,
        ]
        if let mp = mountPoint { out["mountPoint"] = mp }
        if let t = type {
            out["event"] = "disk"
            out["type"] = t
        }
        return out
    }
}

var policy = Policy()
// BSD name -> what we know about every external disk and volume that is present.
var disks: [String: DiskInfo] = [:]
// BSD names of volumes we are mounting ourselves; the approval callback lets these through once.
var selfMounting = Set<String>()
// BSD name -> read-only flag for a mount that must happen once a pending unmount finishes.
var remountAfterUnmount: [String: Bool] = [:]

// kDAReturnNotPermitted, spelled out as a bit pattern so the value does not depend on how
// the C enum is imported (err_local | err_local_diskarbitration | 0x07).
let notPermitted = DAReturn(bitPattern: 0xF8DA_0007)
// Kept alive for the whole run because DADiskMountWithArguments takes unretained pointers.
let readOnlyArgument: CFString = "rdonly" as CFString
let maxParentDepth = 20

let session: DASession = {
    guard let s = DASessionCreate(kCFAllocatorDefault) else {
        fputs("drawgate-helper: could not create a Disk Arbitration session\n", stderr)
        exit(2)
    }
    return s
}()

// MARK: - Output

let outputLock = NSLock()

func writeAll(_ data: Data) {
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard var p = raw.baseAddress else { return }
        var left = raw.count
        while left > 0 {
            let n = write(STDOUT_FILENO, p, left)
            if n <= 0 { return }
            left -= n
            p += n
        }
    }
}

func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    data.append(0x0A)
    outputLock.lock()
    writeAll(data)
    outputLock.unlock()
}

func emitError(_ message: String) {
    emit(["event": "error", "message": message])
}

// MARK: - Disk descriptions

func describe(_ disk: DADisk) -> [String: Any]? {
    guard let dict = DADiskCopyDescription(disk) else { return nil }
    return (dict as NSDictionary) as? [String: Any]
}

func stringValue(_ d: [String: Any], _ key: CFString) -> String? {
    guard let s = d[key as String] as? String else { return nil }
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

func boolValue(_ d: [String: Any], _ key: CFString) -> Bool? {
    return d[key as String] as? Bool
}

func bsdName(_ disk: DADisk) -> String? {
    guard let p = DADiskGetBSDName(disk) else { return nil }
    let s = String(cString: p)
    return s.isEmpty ? nil : s
}

// The disk macOS started from, as a BSD name such as "disk3". It is never touched, even when the
// Mac was started from an external drive: locking it would take the running system away.
let bootDisk: String? = {
    var st = statfs()
    guard statfs("/", &st) == 0 else { return nil }
    let from = withUnsafePointer(to: &st.f_mntfromname) {
        $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { String(cString: $0) }
    }
    // "/dev/disk3s1s1" -> "disk3"
    guard from.hasPrefix("/dev/disk") else { return nil }
    let digits = from.dropFirst("/dev/disk".count).prefix { $0 >= "0" && $0 <= "9" }
    return digits.isEmpty ? nil : "disk" + String(digits)
}()

func isBootDisk(_ bsd: String) -> Bool {
    guard let boot = bootDisk else { return false }
    return bsd == boot || bsd.hasPrefix(boot + "s")
}

// A disk counts as external storage only when its description says so clearly: a card, or any
// drive that is not built in (USB, Thunderbolt, FireWire, eSATA, an external NVMe enclosure).
func isExternalStorage(_ d: [String: Any]) -> Bool {
    if boolValue(d, kDADiskDescriptionVolumeNetworkKey) == true { return false }
    let proto = (stringValue(d, kDADiskDescriptionDeviceProtocolKey) ?? "").lowercased()
    if proto.contains("disk image") || proto.contains("virtual") { return false }
    // Whatever holds the running system stays out of it.
    if let url = d[kDADiskDescriptionVolumePathKey as String] as? NSURL, let path = url.path {
        if path == "/" || path.hasPrefix("/System/Volumes/") { return false }
    }
    let removable = boolValue(d, kDADiskDescriptionMediaRemovableKey) == true
    let isCard = proto == "sd" || proto.contains("secure digital")
    // The card slot built into some Macs reports itself as an internal device, but the card in it
    // is removable media and leaves with the user, so it is treated like a USB stick.
    if isCard && removable { return true }
    guard let internalDevice = boolValue(d, kDADiskDescriptionDeviceInternalKey) else { return false }
    return !internalDevice
}

func registryString(_ entry: io_registry_entry_t, _ keys: [String]) -> String? {
    for key in keys {
        guard let ref = IORegistryEntryCreateCFProperty(entry, key as CFString, kCFAllocatorDefault, 0) else { continue }
        let value = ref.takeRetainedValue()
        if let s = value as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
    }
    return nil
}

// Walks from the disk's IOMedia object up through its parents looking for the USB device.
func usbIdentity(of disk: DADisk) -> (serial: String, vendor: String?, product: String?)? {
    var entry: io_registry_entry_t = DADiskCopyIOMedia(disk)
    if entry == 0 { return nil }
    var serial: String? = nil
    var vendor: String? = nil
    var product: String? = nil
    var depth = 0
    while entry != 0 && depth < maxParentDepth {
        if serial == nil { serial = registryString(entry, ["USB Serial Number", "kUSBSerialNumberString"]) }
        if vendor == nil { vendor = registryString(entry, ["USB Vendor Name", "kUSBVendorString"]) }
        if product == nil { product = registryString(entry, ["USB Product Name", "kUSBProductString"]) }
        if serial != nil { break }
        var parent: io_registry_entry_t = 0
        let kr = IORegistryEntryGetParentEntry(entry, kIOServicePlane, &parent)
        IOObjectRelease(entry)
        entry = (kr == KERN_SUCCESS) ? parent : 0
        depth += 1
    }
    if entry != 0 { IOObjectRelease(entry) }
    guard let s = serial else { return nil }
    return (s, vendor, product)
}

// Walks up from the disk looking for a drive serial number (NVMe and SATA controllers publish one).
func driveSerial(of disk: DADisk) -> String? {
    var entry: io_registry_entry_t = DADiskCopyIOMedia(disk)
    if entry == 0 { return nil }
    var serial: String? = nil
    var depth = 0
    while entry != 0 && depth < maxParentDepth {
        serial = registryString(entry, ["Serial Number"])
        if serial == nil,
           let ref = IORegistryEntryCreateCFProperty(entry, "Device Characteristics" as CFString, kCFAllocatorDefault, 0),
           let dict = ref.takeRetainedValue() as? [String: Any],
           let s = dict["Serial Number"] as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { serial = trimmed }
        }
        if serial != nil { break }
        var parent: io_registry_entry_t = 0
        let kr = IORegistryEntryGetParentEntry(entry, kIOServicePlane, &parent)
        IOObjectRelease(entry)
        entry = (kr == KERN_SUCCESS) ? parent : 0
        depth += 1
    }
    if entry != 0 { IOObjectRelease(entry) }
    return serial
}

func cleanPart(_ s: String?) -> String {
    return (s ?? "").trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: ":", with: "_")
}

func deviceId(for disk: DADisk, _ d: [String: Any]) -> String {
    let vendor = stringValue(d, kDADiskDescriptionDeviceVendorKey)
    let model = stringValue(d, kDADiskDescriptionDeviceModelKey)
    let revision = stringValue(d, kDADiskDescriptionDeviceRevisionKey)
    if let usb = usbIdentity(of: disk) {
        return "usb:" + cleanPart(usb.vendor ?? vendor) + ":" + cleanPart(usb.product ?? model) + ":" + cleanPart(usb.serial)
    }
    // Not a USB device (Thunderbolt, for example): its own serial number tells two drives of the
    // same model apart. Without one, the firmware revision is the best there is.
    if let serial = driveSerial(of: disk) {
        return "disk:" + cleanPart(vendor) + ":" + cleanPart(model) + ":" + cleanPart(serial)
    }
    return "disk:" + cleanPart(vendor) + ":" + cleanPart(model) + ":" + cleanPart(revision)
}

func isReadOnlyMount(_ path: String) -> Bool {
    var st = statfs()
    guard statfs(path, &st) == 0 else { return false }
    return (st.f_flags & UInt32(MNT_RDONLY)) != 0
}

func refresh(_ info: DiskInfo, disk: DADisk, _ d: [String: Any]) {
    if info.id.isEmpty { info.id = deviceId(for: disk, d) }
    info.whole = boolValue(d, kDADiskDescriptionMediaWholeKey) ?? false
    info.mountable = boolValue(d, kDADiskDescriptionVolumeMountableKey) ?? false
    let volumeName = stringValue(d, kDADiskDescriptionVolumeNameKey)
    info.hasVolumeName = volumeName != nil
    info.name = volumeName
        ?? stringValue(d, kDADiskDescriptionMediaNameKey)
        ?? stringValue(d, kDADiskDescriptionDeviceModelKey)
        ?? info.bsd
    if let url = d[kDADiskDescriptionVolumePathKey as String] as? NSURL, let path = url.path, !path.isEmpty {
        info.mounted = true
        info.mountPoint = path
        info.readOnly = isReadOnlyMount(path)
    } else {
        info.mounted = false
        info.mountPoint = nil
        info.readOnly = false
    }
}

// Returns the table entry for a disk, creating it when the disk is external storage.
func record(_ disk: DADisk) -> DiskInfo? {
    guard let bsd = bsdName(disk), !isBootDisk(bsd), let d = describe(disk), isExternalStorage(d) else { return nil }
    let info = disks[bsd] ?? DiskInfo(bsd: bsd)
    refresh(info, disk: disk, d)
    disks[bsd] = info
    return info
}

// What the policy says about one device: nil = blocked, otherwise whether to mount read-only.
func access(for id: String) -> Bool? {
    if !policy.block { return policy.readOnly }
    return policy.allow[id]
}

// MARK: - Mount and unmount

func diskFor(bsd: String) -> DADisk? {
    return DADiskCreateFromBSDName(kCFAllocatorDefault, session, bsd)
}

let mountDone: DADiskMountCallback = { disk, dissenter, _ in
    let bsd = bsdName(disk) ?? "?"
    selfMounting.remove(bsd)
    if let dis = dissenter {
        let status = DADissenterGetStatus(dis)
        let text = (DADissenterGetStatusString(dis) as String?) ?? ""
        emitError("mount \(bsd) failed (\(String(format: "0x%08X", UInt32(bitPattern: status)))) \(text)")
    }
}

let unmountDone: DADiskUnmountCallback = { disk, dissenter, _ in
    let bsd = bsdName(disk) ?? "?"
    if let dis = dissenter {
        remountAfterUnmount.removeValue(forKey: bsd)
        let status = DADissenterGetStatus(dis)
        let text = (DADissenterGetStatusString(dis) as String?) ?? ""
        emitError("unmount \(bsd) failed (\(String(format: "0x%08X", UInt32(bitPattern: status)))) \(text)")
        return
    }
    if let readOnly = remountAfterUnmount.removeValue(forKey: bsd) {
        mountDisk(bsd: bsd, readOnly: readOnly)
    }
}

func mountDisk(bsd: String, readOnly: Bool) {
    guard let disk = diskFor(bsd: bsd) else { return }
    selfMounting.insert(bsd)
    if readOnly {
        var args: [Unmanaged<CFString>?] = [Unmanaged.passUnretained(readOnlyArgument), nil]
        args.withUnsafeMutableBufferPointer { buf in
            DADiskMountWithArguments(disk, nil, DADiskMountOptions(kDADiskMountOptionDefault), mountDone, nil, buf.baseAddress)
        }
    } else {
        DADiskMount(disk, nil, DADiskMountOptions(kDADiskMountOptionDefault), mountDone, nil)
    }
}

func unmountDisk(bsd: String, thenMountReadOnly: Bool? = nil) {
    guard let disk = diskFor(bsd: bsd) else { return }
    if let ro = thenMountReadOnly { remountAfterUnmount[bsd] = ro }
    DADiskUnmount(disk, DADiskUnmountOptions(kDADiskUnmountOptionForce), unmountDone, nil)
}

func volumes(of id: String) -> [DiskInfo] {
    return disks.values.filter { $0.id == id && $0.mountable }.sorted { $0.bsd < $1.bsd }
}

// MARK: - Disk Arbitration callbacks

let approvalCallback: DADiskMountApprovalCallback = { disk, _ in
    guard let bsd = bsdName(disk) else { return nil }
    if selfMounting.contains(bsd) {
        selfMounting.remove(bsd)
        return nil
    }
    guard let info = record(disk) else { return nil }
    guard let readOnly = access(for: info.id) else {
        emit(info.json("blocked"))
        return Unmanaged.passRetained(DADissenterCreate(kCFAllocatorDefault, notPermitted, "Drawgate: this device is locked" as CFString))
    }
    if !readOnly { return nil }
    // Allowed, but read-only: refuse the normal mount and do our own with the rdonly option.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
        if let current = disks[bsd], !current.mounted { mountDisk(bsd: bsd, readOnly: true) }
    }
    return Unmanaged.passRetained(DADissenterCreate(kCFAllocatorDefault, notPermitted, "Drawgate: mounting read-only" as CFString))
}

let appearedCallback: DADiskAppearedCallback = { disk, _ in
    guard let info = record(disk) else { return }
    emit(info.json("appeared"))
}

let disappearedCallback: DADiskDisappearedCallback = { disk, _ in
    guard let bsd = bsdName(disk), let info = disks.removeValue(forKey: bsd) else { return }
    selfMounting.remove(bsd)
    remountAfterUnmount.removeValue(forKey: bsd)
    info.mounted = false
    info.mountPoint = nil
    emit(info.json("disappeared"))
}

let changedCallback: DADiskDescriptionChangedCallback = { disk, _, _ in
    guard let bsd = bsdName(disk), disks[bsd] != nil, let info = record(disk) else { return }
    emit(info.json("changed"))
}

// MARK: - Commands

func handle(line: String) {
    guard let data = line.data(using: .utf8),
          let any = try? JSONSerialization.jsonObject(with: data, options: []),
          let obj = any as? [String: Any],
          let cmd = obj["cmd"] as? String else {
        emitError("bad command line")
        return
    }
    switch cmd {
    case "ping":
        emit(["event": "pong"])

    case "policy":
        var next = Policy()
        next.block = obj["block"] as? Bool ?? false
        next.readOnly = obj["readOnly"] as? Bool ?? false
        for entry in (obj["allow"] as? [[String: Any]]) ?? [] {
            if let id = entry["id"] as? String, !id.isEmpty {
                next.allow[id] = entry["readOnly"] as? Bool ?? false
            }
        }
        policy = next
        emit(["event": "policy", "block": policy.block, "readOnly": policy.readOnly, "allow": policy.allow.count])

    case "list":
        let list = disks.values.sorted { $0.bsd < $1.bsd }.map { $0.json() }
        emit(["event": "list", "disks": list])

    case "unmount":
        guard let id = obj["id"] as? String else { return emitError("unmount: no id") }
        for v in volumes(of: id) where v.mounted {
            remountAfterUnmount.removeValue(forKey: v.bsd)
            unmountDisk(bsd: v.bsd)
        }

    case "mount":
        guard let id = obj["id"] as? String else { return emitError("mount: no id") }
        let readOnly = obj["readOnly"] as? Bool ?? false
        for v in volumes(of: id) {
            if v.mounted {
                if v.readOnly != readOnly { unmountDisk(bsd: v.bsd, thenMountReadOnly: readOnly) }
            } else {
                mountDisk(bsd: v.bsd, readOnly: readOnly)
            }
        }

    case "bluetooth":
        if let on = obj["on"] as? Bool {
            IOBluetoothPreferenceSetControllerPowerState(on ? 1 : 0)
            // The controller takes a moment to change state; report after it has had the chance.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                emit(["event": "bluetooth", "on": IOBluetoothPreferenceGetControllerPowerState() != 0])
            }
        } else {
            emit(["event": "bluetooth", "on": IOBluetoothPreferenceGetControllerPowerState() != 0])
        }

    default:
        emitError("unknown command: \(cmd)")
    }
}

// MARK: - Main

signal(SIGPIPE, SIG_IGN)

DASessionScheduleWithRunLoop(session, CFRunLoopGetMain(), CFRunLoopMode.defaultMode.rawValue)
DARegisterDiskAppearedCallback(session, nil, appearedCallback, nil)
DARegisterDiskDisappearedCallback(session, nil, disappearedCallback, nil)
let watchedKeys = [kDADiskDescriptionVolumePathKey as Any] as CFArray
DARegisterDiskDescriptionChangedCallback(session, nil, watchedKeys, changedCallback, nil)
DARegisterDiskMountApprovalCallback(session, nil, approvalCallback, nil)

// Commands arrive on a background thread and are handled on the main thread, next to the
// Disk Arbitration callbacks, so no locking is needed around the tables above.
let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        DispatchQueue.main.async { handle(line: trimmed) }
    }
    // stdin closed: the service is gone, so leave.
    DispatchQueue.main.async { exit(0) }
}
reader.start()

emit(["event": "ready"])
CFRunLoopRun()
