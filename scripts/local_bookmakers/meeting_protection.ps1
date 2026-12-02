$script:MeetingPauseKey = 'Software\EdgeFinder'
$script:MeetingPauseValue = 'LocalVpnPauseUntilUtc'
$script:DeviceUsageRoot = 'Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore'

function Test-DeviceUsageKey([Microsoft.Win32.RegistryKey]$Key, [ref]$ReadFailed) {
  $started = $Key.GetValue('LastUsedTimeStart')
  $stopped = $Key.GetValue('LastUsedTimeStop')
  if ($null -ne $started -or $null -ne $stopped) {
    if ($started -isnot [long] -or $stopped -isnot [long]) { $ReadFailed.Value = $true }
    elseif ($started -gt 0 -and $stopped -eq 0) { return $true }
  }
  foreach ($name in $Key.GetSubKeyNames()) {
    $child = $null
    try {
      $child = $Key.OpenSubKey($name)
      if ($child -and (Test-DeviceUsageKey $child $ReadFailed)) { return $true }
    } catch { $ReadFailed.Value = $true }
    finally { if ($child) { $child.Dispose() } }
  }
  return $false
}

function Test-MeetingDevice([string]$Capability, [ref]$ReadFailed) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("$script:DeviceUsageRoot\$Capability")
  if ($null -eq $key) { throw 'Chave de uso indisponível.' }
  try { return Test-DeviceUsageKey $key $ReadFailed }
  finally { $key.Dispose() }
}

function Get-MeetingPause([DateTimeOffset]$Now) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:MeetingPauseKey)
  if ($null -eq $key) { return }
  try { $value = $key.GetValue($script:MeetingPauseValue) }
  finally { $key.Dispose() }
  if ($null -eq $value -or ($value -is [long] -and $value -eq 0)) { return }
  if ($value -isnot [long] -or $value -lt 0) { throw 'Prazo de pausa inválido.' }
  $until = [DateTimeOffset]::FromUnixTimeMilliseconds($value)
  if ($until -gt $Now) { return $until }
}

function Set-MeetingPause([long]$Until) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($script:MeetingPauseKey)
  try { $key.SetValue($script:MeetingPauseValue, $Until, [Microsoft.Win32.RegistryValueKind]::QWord) }
  finally { $key.Dispose() }
}

function Test-MeetingMicrophoneSession {
  if (-not ('WindowsCaptureSessions' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'meeting_capture_sessions.cs') -ErrorAction Stop
  }
  return [WindowsCaptureSessions]::IsMicrophoneActive()
}

function Test-MeetingCameraState([ref]$ReadFailed) {
  $cameras = @(Get-PnpDevice -Class Camera -PresentOnly -ErrorAction Stop)
  foreach ($camera in $cameras) {
    try {
      $data = (Get-PnpDeviceProperty -InstanceId $camera.InstanceId -KeyName 'DEVPKEY_Device_PowerData' -ErrorAction Stop).Data
      if ($data -isnot [byte[]] -or $data.Length -lt 12) { throw 'Estado de energia indisponível.' }
      $powerState = [BitConverter]::ToUInt32($data, 4)
      $powerCapabilities = [BitConverter]::ToUInt32($data, 8)
      # Require D3 support. Cameras that stay powered cannot be inferred active this way.
      if ($powerState -notin 1..4 -or ($powerCapabilities -band 8) -eq 0) { throw 'Estado de energia inconclusivo.' }
      if ($powerState -eq 1) { return $true }
    } catch { $ReadFailed.Value = $true }
  }
  return $false
}

function Get-MeetingProtection(
  [scriptblock]$CheckMicrophone = { Test-MeetingMicrophoneSession },
  [scriptblock]$CheckCamera = { param($ReadFailed) Test-MeetingCameraState $ReadFailed }
) {
  $problems = @()
  $until = $null
  try { $until = Get-MeetingPause ([DateTimeOffset]::UtcNow) }
  catch { $problems += 'leitura da pausa indisponível' }
  $deviceInUse = $false
  foreach ($capability in @('microphone', 'webcam')) {
    $device = if ($capability -eq 'microphone') { 'microfone' } else { 'câmera' }
    $readFailed = $false
    $active = $false
    try { $active = Test-MeetingDevice $capability ([ref]$readFailed) }
    catch { $readFailed = $true }
    if ($readFailed) { $problems += "leitura do registro de uso ($device) indisponível" }
    if (-not $active) {
      $nativeFailed = $false
      $fallback = if ($capability -eq 'microphone') { $CheckMicrophone } else { $CheckCamera }
      try { $active = & $fallback ([ref]$nativeFailed) }
      catch { $nativeFailed = $true }
      if ($nativeFailed) { $problems += "estado nativo ($device) indisponível" }
    }
    $deviceInUse = $deviceInUse -or $active
  }
  $reason = $null
  if ($until) { $reason = 'pausado pelo Alex até ' + $until.ToLocalTime().ToString('HH:mm') }
  elseif ($deviceInUse) { $reason = 'microfone/câmera em uso' }
  [pscustomobject]@{ reason = $reason; manualPause = [bool]$until; readErrors = @($problems) }
}

function Wait-MeetingProtection(
  [double]$LimitSeconds = 1200,
  [scriptblock]$Read = { Get-MeetingProtection },
  [scriptblock]$Now = { [Diagnostics.Stopwatch]::GetTimestamp() / [double][Diagnostics.Stopwatch]::Frequency },
  [scriptblock]$Sleep = { param($Seconds) Start-Sleep -Milliseconds ([int][Math]::Ceiling($Seconds * 1000)) }
) {
  $start = & $Now
  $deadline = $start + $LimitSeconds
  $nextCheck = $start + 30
  $state = & $Read
  $reason = $state.reason
  $errors = @($state.readErrors)
  while ($state.reason) {
    $checkAt = [Math]::Min($nextCheck, $deadline)
    $remaining = $checkAt - (& $Now)
    if ($remaining -gt 0) { & $Sleep $remaining }
    if ((& $Now) -ge $deadline) { break }
    $state = & $Read
    $errors += @($state.readErrors)
    $nextCheck = $checkAt + 30
  }
  [pscustomobject]@{
    reason = $reason
    elapsedMs = [Math]::Round(((& $Now) - $start) * 1000)
    timedOut = [bool]($state.reason -and (& $Now) -ge $deadline)
    readErrors = @($errors | Select-Object -Unique)
  }
}
