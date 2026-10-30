Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
logDir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Helix"
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)
shell.CurrentDirectory = root
cmd = "cmd.exe /d /c npm.cmd run dev -w @helix/desktop > """ & logDir & "\launcher.log"" 2>&1"
shell.Run cmd, 0, False
