$ErrorActionPreference = 'Stop'
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
if (-not $desktop -or -not [IO.Directory]::Exists($desktop)) { throw 'Área de trabalho indisponível.' }
$shell = New-Object -ComObject WScript.Shell
$launcher = Join-Path $PSScriptRoot 'meeting_pause.vbs'
$names = [ordered]@{'Edge Finder — pausar 2 h' = 'pause'; 'Edge Finder — retomar' = 'resume'}
foreach ($name in $names.Keys) {
  $file = Join-Path $desktop ($name + '.lnk')
  if (Test-Path -LiteralPath $file) {
    $existing = $shell.CreateShortcut($file)
    if ($existing.Arguments -notmatch 'meeting_pause\.vbs" (pause|resume)$') {
      throw "Já existe um atalho com este nome: $name."
    }
  }
}
foreach ($name in $names.Keys) {
  $shortcut = $shell.CreateShortcut((Join-Path $desktop ($name + '.lnk')))
  $shortcut.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $shortcut.Arguments = '"' + $launcher + '" ' + $names[$name]
  $shortcut.WorkingDirectory = $PSScriptRoot
  $shortcut.Save()
}
