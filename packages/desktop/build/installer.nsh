; Runs after Helix's files are in place. The driver is installed silently here,
; so a Helix user only ever runs the Helix installer and never sees WinFsp.
; It is deliberately left installed on uninstall: other apps (rclone, SSHFS-Win)
; may share it, and removing a kernel driver without asking is riskier than
; leaving it. Windows never installs the driver unless this installer runs.

!macro customInstall
  IfFileExists "$INSTDIR\resources\vendor\winfsp.msi" 0 helix_driver_absent
    DetailPrint "Installing the Helix filesystem driver..."
    ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\resources\vendor\winfsp.msi" /qn /norestart' $0
    DetailPrint "Helix filesystem driver installer finished with code $0"
  helix_driver_absent:
!macroend
