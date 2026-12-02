Option Explicit
Dim shell, files, script, action
If WScript.Arguments.Count <> 1 Then WScript.Quit 64
action = WScript.Arguments(0)
If action <> "pause" And action <> "resume" Then WScript.Quit 64
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
script = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "meeting_pause.ps1")
WScript.Quit shell.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & script & """ " & action, 0, True)
