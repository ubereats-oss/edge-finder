param([Parameter(Mandatory=$true)][ValidateSet('pause','resume')][string]$Action)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'meeting_protection.ps1')
$shell = New-Object -ComObject WScript.Shell
try {
  if ($Action -eq 'pause') {
    $until = [DateTimeOffset]::UtcNow.AddHours(2)
    Set-MeetingPause ($until.ToUnixTimeMilliseconds())
    $message = 'Pausado até ' + $until.ToLocalTime().ToString('HH:mm')
  } else {
    Set-MeetingPause 0
    $message = 'Retomado'
  }
  $null = $shell.Popup($message, 3, 'Edge Finder', 64)
} catch {
  $null = $shell.Popup('Não foi possível atualizar a pausa.', 5, 'Edge Finder', 16)
  exit 1
}
