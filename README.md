<p align="center">
  <img src="app/icons/icon-192.png" width="96" height="96" alt="Portlock icon">
</p>

<h1 align="center">Portlock</h1>

<p align="center">
  <a href="https://hanish-tolana.github.io/portlock/media/explainer.mp4"><img src="docs/preview.gif" width="720" alt="Watch the explainer: a USB drive is plugged in, Portlock asks for the password, and Wi-Fi is locked on a schedule"></a><br>
  <sub><a href="https://hanish-tolana.github.io/portlock/media/explainer.mp4">▶ Watch the 37-second explainer</a></sub>
</p>

<p align="center">
  Data leak prevention for Windows and Mac.<br>
  USB drives, card readers and phones stay blocked until the Portlock password is typed. Wi-Fi, Ethernet, Bluetooth,
  AirDrop and Nearby Sharing can be locked too, on a schedule if you like, with a log of everything that happened.
  No account and no server.
</p>

## Website

**[hanish-tolana.github.io/portlock →](https://hanish-tolana.github.io/portlock/)**

## Download

| System  | Download |
| ------- | -------- |
| Windows | [Portlock-Windows-Setup.exe](https://github.com/hanish-tolana/portlock/releases/latest/download/Portlock-Windows-Setup.exe) (Windows 10 and 11, 64-bit) |
| Mac     | [Portlock-Mac.dmg](https://github.com/hanish-tolana/portlock/releases/latest/download/Portlock-Mac.dmg) (macOS 12 or newer, Apple silicon and Intel) |

Install it with an administrator account. When the installer finishes, Portlock opens and asks you to choose the
Portlock password; from then on every account on the computer is protected and every account needs that password to
open a device. **Eject any USB drive you are using before you install**: drives that are connected at that moment are
blocked too, so you would have to unlock or trust them right after setup.

The apps are not code-signed yet, so your computer will warn you the first time:

- **Windows:** SmartScreen says "Windows protected your PC". Click **More info**, then **Run anyway**.
- **Mac:** macOS says it can't verify the developer. Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
  Portlock then asks for your Mac password once to install its background service.

## What it does

- **External storage is blocked by default.** Flash drives, card readers, external disks and SSDs. On Windows also
  phones and cameras in file-transfer mode; on a Mac also Thunderbolt drives. Keyboards, mice, webcams, printers and
  audio devices are untouched.
- **A prompt appears when something is plugged in.** Type the password and choose *full* or *read-only* access, for
  15 minutes, an hour, 4 hours or until the device is removed. Unplugging a device always locks it again.
- **Read-only mode.** Copy files from a drive, but not onto it. It can be the rule for every drive or chosen per unlock.
- **Trusted devices.** A drive you trust (a company backup disk, say) is opened automatically, in full or read-only.
  Everything else keeps asking.
- **Wi-Fi, Ethernet, Bluetooth, AirDrop and Nearby Sharing** can each be locked. Portlock turns the adapters or radios
  off and keeps them off; if someone turns one back on from the system menu it is switched off again within seconds.
- **Lock schedule.** Inside the hours you choose your settings apply; outside them (nights and weekends, for example)
  everything is locked.
- **Pause.** Open everything for 15 minutes to 24 hours with the password. Protection returns by itself.
- **Event log with export.** Every device plugged in or removed, every unlock, wrong password, setting change, pause and
  schedule change, with the time. Export it as a spreadsheet (CSV) for an audit.
- **One password for the whole computer.** Chosen at install, changeable in Settings, required to uninstall.
- **Menu bar / tray app** in light and dark mode, with liquid glass on the floating controls. It respects *Reduce motion*
  and works with a keyboard and screen readers.

## How it works

Portlock has two parts:

- A **background service** that runs as the system account (Windows: a scheduled task that starts at boot; Mac: a
  LaunchDaemon). It owns the password, the settings and the log, and it applies the rules. It keeps running when nobody
  is signed in, and a standard user cannot stop it.
- A **tray app** in each signed-in account that shows the prompt, the settings and the log. It talks to the service over
  a local named pipe (Windows) or Unix socket (Mac). It never holds the password: a correct password gives it a
  short-lived token for the one action.

On **Windows** the service applies the device-installation restriction policies Windows itself provides (the same ones
corporate device-control software uses), disables and re-enables the individual storage devices, sets the
removable-storage *deny write* policy for read-only mode, disables network adapters by type, turns Bluetooth radios off
and switches Nearby Sharing off through policy. Everything is undone when Portlock is uninstalled.

On a **Mac** a small helper written in Swift watches disks with DiskArbitration and vetoes the mount of any storage
volume that is not allowed (or mounts it read-only). Wi-Fi and Ethernet are turned off with `networksetup`, Bluetooth
through IOBluetooth, and AirDrop through the per-user Finder preference.

## Honest limits

- **An administrator can remove any security tool, and Portlock is no exception.** Standard users cannot stop it or
  change its settings. The uninstaller asks for the Portlock password, and the service logs its own stop, so a removal
  leaves a trace in the log you exported. On a Mac, Apple's tamper-proof Endpoint Security framework is reserved for
  notarized apps with a special entitlement, which a free open-source project does not have.
- **It controls storage, not every kind of transfer.** Cloud uploads, email, screenshots and the camera on a phone are
  outside its scope (locking Wi-Fi and Ethernet removes the network altogether, which may be what you want on a
  kiosk or a lab machine).
- **A Mac does not block phones and cameras.** They do not appear as disks there (Photos and Image Capture read them
  directly), so Portlock cannot refuse them. On Windows they are blocked like any drive. Windows in turn blocks USB
  storage only; a Thunderbolt drive is not stopped there.
- **The schedule trusts the computer's clock.** It keeps the time zone it was saved in, so changing the time zone (which
  Windows allows any user) does not move it. Setting the clock itself needs an administrator, on both systems.
- **Read-only on Windows applies to all removable drives at once** while any read-only session is open, because Windows
  offers one policy for the whole class. On a Mac each volume is mounted read-only on its own.
- **No password recovery, by design.** Uninstalling asks for the Portlock password, undoes every rule and forgets the
  settings. If the password is lost, an administrator can still reset Portlock: on Windows delete the folder
  `C:\ProgramData\Portlock` from an administrator prompt and restart the computer; on a Mac run
  `sudo /Applications/Portlock.app/Contents/Resources/app.asar.unpacked/mac/uninstall.sh --purge`. Portlock then starts
  fresh the next time it is opened and asks for a new password.

## Privacy

Portlock has no account, no server, no analytics and no trackers, and it makes no network connections at all. The
password is stored as a salted scrypt hash in a folder only administrators can read
(`C:\ProgramData\Portlock` on Windows, `/Library/Application Support/Portlock` on a Mac), next to the settings and
the log. Nothing is sent anywhere.

## Run it from source

You need [Node.js](https://nodejs.org/) 20 or newer.

```sh
git clone https://github.com/hanish-tolana/portlock.git
cd portlock
npm install
npm start
```

`npm start` runs the tray app against a **fake service** with a demo USB drive, so you can click through everything
without administrator rights or a real device. To try a plug-in prompt, write a command file in the fake service folder
(`.portlock-dev/plug.json`, next to the project):

```json
{ "plug": "demo-2", "name": "Kingston DataTraveler 32 GB" }
```

To run the real service during development:

```sh
# Windows, in an administrator PowerShell
$env:ELECTRON_RUN_AS_NODE = 1; node_modules\.bin\electron service\index.cjs --driver real

# Mac (the helper must be compiled first, see below)
sudo ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron service/index.cjs --driver real
```

### Build the installers

```sh
npm run dist          # Windows installer on Windows, DMG on a Mac
```

On a Mac compile the helper first:

```sh
swiftc -O -framework DiskArbitration -framework IOKit -framework IOBluetooth \
  -o mac/portlock-helper mac/portlock-helper.swift
```

The GitHub Actions workflow in `.github/workflows/release.yml` does both whenever a `v*` tag is pushed and attaches the
installers to a release.

### Tests

```sh
npm test
```

The tests cover the password hashing and rate limiting, the schedule, the log and CSV export, the core rules
(sessions, trusted devices, pause, schedule, plan generation), the IPC over a real socket, the Windows device-list parser
and the Mac driver with a scripted helper.

## Project layout

```
service/            the privileged background service (Node, started through the app's own binary)
  core.cjs          rules, password, sessions, schedule, log: everything that decides
  ipc.cjs           named pipe / Unix socket JSON protocol
  drivers/win*      Windows: device listing and policy scripts (PowerShell)
  drivers/mac.cjs   Mac: talks to the Swift helper and networksetup
  drivers/fake.cjs  a fake driver for development and tests
mac/                Swift helper, LaunchDaemon/LaunchAgent plists, install and uninstall scripts
desktop/            Electron tray app and the prompt window (main process and preload)
app/                the app's interface (plain HTML, CSS and JavaScript, no framework)
build/              installer resources and the NSIS script (service task, uninstall gate)
site/               the website
media/              the explainer video scene and renderer
test/               node:test suites
```

## Explainer video

`media/explainer.html` is the scene for the explainer, drawn with the app's own styles. `media/render.mjs` renders it
frame by frame with headless Edge or Chrome and ffmpeg. See `media/README.md`.

## License

[MIT](LICENSE)
