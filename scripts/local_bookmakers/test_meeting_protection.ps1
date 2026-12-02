$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'meeting_protection.ps1')
$suffix = [guid]::NewGuid().ToString('N')
$script:MeetingPauseKey = "Software\EdgeFinder-MeetingTest-$suffix"
$script:DeviceUsageRoot = "$script:MeetingPauseKey\ConsentStore"
$script:passed = 0

function Read-TestMeetingProtection {
  Get-MeetingProtection -CheckMicrophone { $false } -CheckCamera { $false }
}

function Assert($Condition, $Message) {
  if (-not $Condition) { throw $Message }
  $script:passed++
}

function Set-TestDevice($Capability, $Stopped) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("$script:DeviceUsageRoot\$Capability\NonPackaged\Aplicativo-De-Teste")
  try {
    $key.SetValue('LastUsedTimeStart', [long]1, 'QWord')
    $key.SetValue('LastUsedTimeStop', [long]$Stopped, 'QWord')
  } finally { $key.Dispose() }
}

function Measure-TestWait($StateAfter, $Limit = 1200, [string]$BusyReason = 'microfone/câmera em uso', [int]$ReadSeconds = 0) {
  $script:time = 0
  $script:intervals = @()
  $script:stateAfter = $StateAfter
  $script:busyReason = $BusyReason
  $script:readSeconds = $ReadSeconds
  Wait-MeetingProtection -LimitSeconds $Limit -Now { $script:time } -Sleep {
    param($Seconds)
    $script:intervals += $Seconds
    $script:time += $Seconds
  } -Read {
    $reason = if ($script:time -lt $script:stateAfter) { $script:busyReason }
    $script:time += $script:readSeconds
    @{ reason = $reason; readErrors = @() }
  }
}

try {
  Set-TestDevice 'microphone' 0
  Set-TestDevice 'webcam' 2
  $state = Read-TestMeetingProtection
  Assert ($state.reason -eq 'microfone/câmera em uso') 'Microfone ativo não pulou a conexão.'
  Assert (($state | ConvertTo-Json) -notmatch 'Aplicativo-De-Teste') 'O nome do programa vazou.'
  Set-TestDevice 'microphone' 2
  Set-TestDevice 'webcam' 0
  Assert ((Read-TestMeetingProtection).reason -eq 'microfone/câmera em uso') 'Câmera ativa não pulou a conexão.'
  Set-TestDevice 'webcam' 2
  $now = [DateTimeOffset]::UtcNow
  $until = $now.AddHours(2)
  Set-MeetingPause ($until.ToUnixTimeMilliseconds())
  $state = Read-TestMeetingProtection
  Assert ($state.manualPause -and $state.reason -eq ('pausado pelo Alex até ' + $until.ToLocalTime().ToString('HH:mm'))) 'Pausa vigente sem horário.'
  $renewed = $now.AddMinutes(5).AddHours(2)
  Set-MeetingPause ($renewed.ToUnixTimeMilliseconds())
  Assert ((Get-MeetingPause $now).ToUnixTimeMilliseconds() -eq $renewed.ToUnixTimeMilliseconds()) 'Clique repetido não substituiu o prazo.'
  Set-MeetingPause ($now.AddMinutes(-1).ToUnixTimeMilliseconds())
  Assert ($null -eq (Read-TestMeetingProtection).reason) 'Pausa vencida pulou a conexão.'
  Set-MeetingPause ($until.ToUnixTimeMilliseconds())
  Set-MeetingPause 0
  Assert ((Read-TestMeetingProtection | ConvertTo-Json -Compress) -match '"reason":null') 'Retomar deixou pausa ativa.'
  $released = Measure-TestWait 50
  Assert ($released.elapsedMs -eq 60000 -and -not $released.timedOut -and ($script:intervals -join ',') -eq '30,30') 'Espera não liberou na próxima consulta de 30 segundos.'
  $manualWait = Measure-TestWait 1 -BusyReason 'pausado pelo Alex até 08:15'
  Assert ($manualWait.elapsedMs -eq 30000 -and $manualWait.reason -eq 'pausado pelo Alex até 08:15') 'Pausa manual deve adiar uma desconexão própria.'
  $slowReader = Measure-TestWait 50 -ReadSeconds 2
  Assert ($slowReader.elapsedMs -eq 62000 -and ($script:intervals -join ',') -eq '28,28') 'Tempo de leitura não pode atrasar a próxima consulta.'
  $timedOut = Measure-TestWait 1201 -ReadSeconds 2
  Assert ($timedOut.elapsedMs -eq 1200000 -and $timedOut.timedOut -and $script:intervals.Count -eq 40) 'Espera não respeitou o teto de 20 minutos.'
  $priorDeviceRoot = $script:DeviceUsageRoot
  $script:DeviceUsageRoot += '-ausente'
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:MeetingPauseKey,$true)
  try { $key.SetValue($script:MeetingPauseValue, 'inválido', 'String') }
  finally { $key.Dispose() }
  $missing = Read-TestMeetingProtection
  Assert (-not $missing.reason -and $missing.readErrors.Count -eq 3) 'Falha de registro deve permitir a coleta e registrar os três motivos.'
  $missingWait = Wait-MeetingProtection -Read { Read-TestMeetingProtection } -Sleep { throw 'Falha de leitura não deveria segurar a desconexão.' }
  Assert (-not $missingWait.timedOut -and $missingWait.readErrors.Count -eq 3) 'Falha de registro deve permitir desconectar.'
  $script:DeviceUsageRoot = $priorDeviceRoot
  Set-TestDevice 'webcam' 0
  $partial = Read-TestMeetingProtection
  Assert ($partial.reason -eq 'microfone/câmera em uso' -and $partial.readErrors.Count -eq 1) 'Falha da pausa não deve suprimir uma câmera confirmada.'
  Set-MeetingPause 0
  Set-TestDevice 'webcam' 2
  $nativeMicrophone = Get-MeetingProtection -CheckMicrophone { $true } -CheckCamera { $false }
  Assert ($nativeMicrophone.reason -eq 'microfone/câmera em uso') 'Sessão nativa ativa deve proteger mesmo com registro antigo.'
  $nativeCamera = Get-MeetingProtection -CheckMicrophone { $false } -CheckCamera { $true }
  Assert ($nativeCamera.reason -eq 'microfone/câmera em uso') 'Estado nativo da câmera deve proteger mesmo com registro antigo.'
  $nativeFailed = Get-MeetingProtection -CheckMicrophone { throw 'erro simulado' } -CheckCamera { $false }
  Assert (-not $nativeFailed.reason -and $nativeFailed.readErrors.Count -eq 1) 'Falha da consulta nativa deve ser registrada sem bloquear a rotina.'
} finally {
  [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($script:MeetingPauseKey, $false)
}
Write-Output "$script:passed verificações da proteção de reuniões aprovadas."
