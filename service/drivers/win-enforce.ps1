# Applies a Drawgate plan on Windows. Runs as SYSTEM from the service.
# Reads one JSON object from stdin: { usb: { block, readOnly, allow: [{id, readOnly}] }, wifi, lan, bluetooth, sharing, cleanup }
# Prints a JSON result. Every step is independent: one failure never stops the others.
$ErrorActionPreference = 'Continue'
$plan = [Console]::In.ReadToEnd() | ConvertFrom-Json
$errors = New-Object System.Collections.Generic.List[string]
$done = New-Object System.Collections.Generic.List[string]

function Step($name, [scriptblock]$body) {
  try { & $body; $done.Add($name) } catch { $errors.Add("$name`: $($_.Exception.Message)") }
}

$restrict = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DeviceInstall\Restrictions'
$removable = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\RemovableStorageDevices'
$cdpPolicy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System'
# Hardware IDs of everything that stores files over USB: mass storage (sticks, card readers,
# external disks, phones in disk mode), still-image devices (cameras, iPhones) and MTP phones.
# The block sits on the USB device itself. The disk below it is deliberately not on this list:
# Windows would keep refusing that disk after its USB device was unlocked.
$denyIds = @('USB\Class_08', 'USB\Class_06', 'USB\MS_COMP_MTP')
$wpdClass = '{eec5ad98-8080-425f-922a-dabf3de3f69a}'
$removableGuids = @('{53f56307-b6bf-11d0-94f2-00a0c91efb8b}', '{6AC27878-A6FA-4155-BA85-F98F491D4F33}', '{F33FDC04-D1AC-4E8E-9A30-19BBD4B108AE}')

# What Drawgate itself switched off. On unlock only these are switched back on, so an adapter,
# Bluetooth radio or sharing setting that the user turned off stays off.
$stateDir = Join-Path $env:ProgramData 'Drawgate'
$stateFile = Join-Path $stateDir 'turned-off.json'
$off = @{ net = @(); bluetooth = @(); sharing = $false }
try {
  if (Test-Path $stateFile) {
    $saved = Get-Content $stateFile -Raw | ConvertFrom-Json
    $off.net = @($saved.net | Where-Object { $_ })
    $off.bluetooth = @($saved.bluetooth | Where-Object { $_ })
    $off.sharing = [bool]$saved.sharing
  }
} catch { }

. (Join-Path $PSScriptRoot 'win-devices.ps1')

# The connected USB storage devices and everything below them. Read again after a device is started,
# because its disk and volumes only appear then.
$script:devices = @()
function Read-Devices {
  try { $script:devices = @(Get-DrawgateDevices | Where-Object { $_ }) } catch { $script:devices = @(); $errors.Add("list devices: $($_.Exception.Message)") }
}
function Test-Allowed($id) {
  return (-not $plan.usb.block) -or (@($plan.usb.allow | Where-Object { $_.id -eq $id }).Count -gt 0)
}
# Instance IDs Windows may install while USB is locked: every allowed device, plus what sits below
# the ones that are connected (their disk, volumes and phone storage).
function Get-AllowIds {
  $ids = @($plan.usb.allow | ForEach-Object { [string]$_.id } | Where-Object { $_ })
  foreach ($d in $script:devices) {
    if ($ids -contains $d.id) { $ids += @($d.tree | ForEach-Object { [string]$_.id }) }
  }
  return , @($ids | Select-Object -Unique)
}

function Set-List($path, $items) {
  if (Test-Path $path) { Remove-Item $path -Recurse -Force }
  New-Item $path -Force | Out-Null
  $i = 1
  foreach ($it in $items) { New-ItemProperty $path -Name ([string]$i) -Value $it -PropertyType String -Force | Out-Null; $i++ }
}

$cleanup = [bool]$plan.cleanup
if ($cleanup) {
  Step 'policies' {
    if (Test-Path $restrict) { Remove-Item $restrict -Recurse -Force }
    foreach ($g in $removableGuids) { $p = Join-Path $removable $g; if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
    if (Test-Path $cdpPolicy) { Remove-ItemProperty $cdpPolicy -Name EnableCdp -ErrorAction SilentlyContinue }
  }
  $plan = [pscustomobject]@{ usb = [pscustomobject]@{ block = $false; readOnly = $false; allow = @() }; wifi = $false; lan = $false; bluetooth = $false; sharing = $false }
  Read-Devices
} else {
  Read-Devices
  Step 'policies' {
    New-Item $restrict -Force | Out-Null
    New-ItemProperty $restrict -Name AllowDenyLayered -Value 1 -PropertyType DWord -Force | Out-Null
    $deny = if ($plan.usb.block) { 1 } else { 0 }
    New-ItemProperty $restrict -Name DenyDeviceIDs -Value $deny -PropertyType DWord -Force | Out-Null
    New-ItemProperty $restrict -Name DenyDeviceIDsRetroactive -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty $restrict -Name DenyDeviceClasses -Value $deny -PropertyType DWord -Force | Out-Null
    New-ItemProperty $restrict -Name DenyDeviceClassesRetroactive -Value 1 -PropertyType DWord -Force | Out-Null
    New-ItemProperty $restrict -Name AllowDeviceInstanceIDs -Value 1 -PropertyType DWord -Force | Out-Null
    Set-List (Join-Path $restrict 'DenyDeviceIDs') $denyIds
    Set-List (Join-Path $restrict 'DenyDeviceClasses') @($wpdClass)
    Set-List (Join-Path $restrict 'AllowDeviceInstanceIDs') (Get-AllowIds)
    $denyWrite = if ($plan.usb.readOnly) { 1 } else { 0 }
    foreach ($g in $removableGuids) {
      $p = Join-Path $removable $g
      New-Item $p -Force | Out-Null
      New-ItemProperty $p -Name Deny_Write -Value $denyWrite -PropertyType DWord -Force | Out-Null
    }
  }
}

# Devices already connected: start the allowed ones, stop the rest.
Step 'devices' {
  $startedSome = $false
  foreach ($d in $script:devices) {
    $allowed = Test-Allowed $d.id
    if ($allowed -and -not $d.started) {
      pnputil /enable-device "$($d.id)" | Out-Null
      pnputil /restart-device "$($d.id)" | Out-Null
      $startedSome = $true
    } elseif (-not $allowed -and $d.started) {
      pnputil /disable-device "$($d.id)" | Out-Null
    } elseif ($allowed -and $d.started -and $plan.restartAllowed) {
      pnputil /restart-device "$($d.id)" | Out-Null
      $startedSome = $true
    }
  }
  # A device that was just started shows its disk a moment later. Put that disk on the allow list
  # too and start it if an earlier rule left it switched off.
  if ($startedSome) { Start-Sleep -Milliseconds 2500; Read-Devices }
  if (-not $cleanup) {
    $allowPath = Join-Path $restrict 'AllowDeviceInstanceIDs'
    $want = Get-AllowIds
    $have = @()
    if (Test-Path $allowPath) { $k = Get-Item $allowPath; $have = @($k.GetValueNames() | ForEach-Object { [string]$k.GetValue($_) }) }
    if ((@($want | Sort-Object) -join '|') -ne (@($have | Sort-Object) -join '|')) { Set-List $allowPath $want }
  }
  foreach ($d in $script:devices) {
    if (-not (Test-Allowed $d.id)) { continue }
    foreach ($c in $d.tree) {
      if (-not $c.started) { pnputil /enable-device "$($c.id)" | Out-Null }
    }
  }
}

Step 'network' {
  foreach ($a in (Get-NetAdapter -Physical -ErrorAction Stop)) {
    $kind = $null
    if ($a.PhysicalMediaType -eq 'Native 802.11') { $kind = 'wifi' }
    elseif ($a.PhysicalMediaType -eq '802.3') { $kind = 'lan' }
    if (-not $kind) { continue }
    $block = [bool]$plan.$kind
    $enabled = $a.AdminStatus -eq 'Up'
    $key = [string]$a.InterfaceGuid
    if ($block -and $enabled) {
      Disable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop
      if ($off.net -notcontains $key) { $off.net = @($off.net) + $key }
    } elseif (-not $block) {
      if (-not $enabled -and ($off.net -contains $key)) { Enable-NetAdapter -Name $a.Name -Confirm:$false -ErrorAction Stop }
      $off.net = @($off.net | Where-Object { $_ -ne $key })
    }
  }
}

Step 'bluetooth' {
  $radios = Get-PnpDevice -Class Bluetooth -ErrorAction Stop | Where-Object { $_.InstanceId -match '^(USB|PCI)\\' }
  foreach ($r in $radios) {
    $on = $r.Status -eq 'OK'
    $key = [string]$r.InstanceId
    if ($plan.bluetooth -and $on) {
      pnputil /disable-device "$key" | Out-Null
      if ($off.bluetooth -notcontains $key) { $off.bluetooth = @($off.bluetooth) + $key }
    } elseif (-not $plan.bluetooth) {
      if (-not $on -and $r.Status -ne 'Unknown' -and ($off.bluetooth -contains $key)) { pnputil /enable-device "$key" | Out-Null }
      $off.bluetooth = @($off.bluetooth | Where-Object { $_ -ne $key })
    }
  }
}

Step 'sharing' {
  New-Item $cdpPolicy -Force | Out-Null
  if ($plan.sharing) { New-ItemProperty $cdpPolicy -Name EnableCdp -Value 0 -PropertyType DWord -Force | Out-Null }
  else { Remove-ItemProperty $cdpPolicy -Name EnableCdp -ErrorAction SilentlyContinue }
  # Each user's own Nearby Sharing switch is only touched while locking, and when undoing our own lock.
  $touchUsers = $plan.sharing -or $off.sharing
  $off.sharing = [bool]$plan.sharing
  $v = if ($plan.sharing) { 0 } else { 1 }
  if ($touchUsers) { foreach ($hive in (Get-ChildItem Registry::HKEY_USERS | Where-Object { $_.PSChildName -match '^S-1-5-21-\d+-\d+-\d+-\d+$' })) {
    $cdp = "Registry::$($hive.Name)\Software\Microsoft\Windows\CurrentVersion\CDP"
    New-Item $cdp -Force | Out-Null
    New-ItemProperty $cdp -Name NearShareChannelUserAuthzPolicy -Value $v -PropertyType DWord -Force | Out-Null
    New-ItemProperty $cdp -Name CdpSessionUserAuthzPolicy -Value $v -PropertyType DWord -Force | Out-Null
  } }
}

Step 'remember' {
  if ($cleanup) {
    if (Test-Path $stateFile) { Remove-Item $stateFile -Force }
  } else {
    New-Item $stateDir -ItemType Directory -Force | Out-Null
    [pscustomobject]@{ net = @($off.net); bluetooth = @($off.bluetooth); sharing = $off.sharing } | ConvertTo-Json -Compress | Set-Content $stateFile -Encoding UTF8
  }
}

[pscustomobject]@{ done = $done; errors = $errors } | ConvertTo-Json -Compress
