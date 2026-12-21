# Lists the USB storage devices that are connected, with everything below them in the device tree.
# It asks Windows for structured data (class GUIDs, hardware IDs, error codes), never for text that
# is translated, so it works the same on every display language.
#
# Run directly, it prints one JSON object: { devices: [ { id, name, classGuid, started, ids, tree } ] }
# win-enforce.ps1 dot-sources it and calls Get-PortlockDevices itself.

function Get-PortlockChildren([string]$id) {
  try {
    $p = Get-PnpDeviceProperty -InstanceId $id -KeyName 'DEVPKEY_Device_Children' -ErrorAction Stop
    return @($p.Data | Where-Object { $_ })
  } catch { return @() }
}

function Get-PortlockDevices {
  $wpd = '{eec5ad98-8080-425f-922a-dabf3de3f69a}'
  $all = @(Get-CimInstance Win32_PnPEntity -Filter 'Present = TRUE' -Property PNPDeviceID, Name, ClassGuid, ConfigManagerErrorCode, HardwareID, CompatibleID -ErrorAction Stop)
  $byId = @{}
  foreach ($e in $all) { if ($e.PNPDeviceID) { $byId[$e.PNPDeviceID.ToUpperInvariant()] = $e } }
  $out = @()
  foreach ($e in $all) {
    $id = [string]$e.PNPDeviceID
    if (-not $id.StartsWith('USB\', [System.StringComparison]::OrdinalIgnoreCase)) { continue }
    $ids = @(@($e.HardwareID) + @($e.CompatibleID) | Where-Object { $_ })
    $isStorage = ([string]$e.ClassGuid -ieq $wpd) -or (@($ids | Where-Object { $_ -match '^USB\\(Class_08|Class_06)(&|$)' -or $_ -match '^USB\\MS_COMP_MTP' }).Count -gt 0)
    if (-not $isStorage) { continue }
    # Everything below the device: the disk, its volumes, a phone's storage.
    $tree = @()
    $queue = @(@{ id = $id; depth = 0 })
    $seen = @{}
    while ($queue.Count -gt 0) {
      $node = $queue[0]
      $queue = @($queue | Select-Object -Skip 1)
      if ($node.depth -ge 4) { continue }
      foreach ($childId in (Get-PortlockChildren $node.id)) {
        $key = $childId.ToUpperInvariant()
        if ($seen[$key]) { continue }
        $seen[$key] = $true
        $c = $byId[$key]
        $tree += [pscustomobject]@{
          id        = $childId
          name      = if ($c) { [string]$c.Name } else { '' }
          classGuid = if ($c) { [string]$c.ClassGuid } else { '' }
          started   = if ($c) { $c.ConfigManagerErrorCode -eq 0 } else { $false }
        }
        $queue += @{ id = $childId; depth = $node.depth + 1 }
      }
    }
    $out += [pscustomobject]@{
      id        = $id
      name      = [string]$e.Name
      classGuid = [string]$e.ClassGuid
      started   = $e.ConfigManagerErrorCode -eq 0
      ids       = @($ids)
      tree      = @($tree)
    }
  }
  return $out
}

if ($MyInvocation.InvocationName -ne '.') {
  $ErrorActionPreference = 'Stop'
  try {
    $list = @(Get-PortlockDevices | Where-Object { $_ })
    ConvertTo-Json -InputObject ([pscustomobject]@{ devices = @($list) }) -Depth 6 -Compress
  } catch {
    ConvertTo-Json -InputObject ([pscustomobject]@{ error = [string]$_.Exception.Message }) -Compress
    exit 1
  }
}
