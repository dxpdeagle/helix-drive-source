# Windows File Explorer drive

Helix exposes the group VFS through a loopback-only WebDAV server and gives it a Windows drive letter in one of two ways:

- **Driver mode (default in the Helix installer).** Helix ships its own filesystem driver (WinFsp) and rclone inside `Helix-Setup-<version>.exe`. Setup installs the driver silently, and the app mounts the drive through it. Explorer then reports the group's own total size and free space, and the drive sits under **Devices and drives** like Google Drive, not under Network locations.
- **WebDAV fallback.** If the driver is not present or fails to start, Helix maps the same server with the WebClient redirector through `net use`. Explorer's size bar then copies this PC's local disk; the app's own numbers stay correct.

In both modes the UNC/loopback path contains a random capability token, the letter carries the group name plus the group's usable size (for example `helix - 5 GB`), and the Helix icon. The in-app Files view remains the fallback for any Windows build where the drive misbehaves.

## Driver-backed drive

`packages/desktop/src/main/fsp-mount.ts` is the driver mount. On mount Helix:

1. Checks for `WinFsp\bin\winfsp-x64.dll` under `Program Files`, `Program Files (x86)` or `System32` and for the bundled `resources/vendor/rclone.exe`.
2. Brands the letter (`DriveIcons\<letter>` label and icon), then starts
   `rclone mount ":webdav,url='http://127.0.0.1:<port>/<token>/',vendor=other:" X: --volname "<label>" --vfs-cache-mode writes --vfs-cache-max-size <cache>M --cache-dir <userData>\helix\vfs --dir-cache-time 2s --attr-timeout 1s --log-level ERROR --log-file <userData>\helix\data\rclone.log`.
3. Waits until the letter answers a directory stat (20 s), otherwise kills the child, removes the branding and falls back to the WebDAV mapping with a visible warning.

Capacity comes from the same quota properties the server already sends: rclone's WebDAV backend turns `DAV:quota-used-bytes` and `DAV:quota-available-bytes` into the filesystem's `GetVolumeInfo`, which WinFsp passes to Explorer. Total is therefore stored + group-free bytes, which for a fully replicated group is the contributed storage divided by the replication factor. The label is computed from the same total, so the name and the bar agree.

Writes go through rclone's `writes` VFS mode: a file is buffered in `<userData>\helix\vfs` until the upload to the loopback server completes, capped by the Settings cache limit (256 MB floor) and not counted as group storage. Reads stream directly. The `--cache-dir` is deliberately outside the storage folder, and the mount never exposes a local path.

Unmount sends `taskkill /PID <pid> /T`, then force-kills after 4 s (Windows often treats a console process as not closable, so the force path is the normal one), removes the `DriveIcons` keys and waits for the letter to be released. A file that was mid-upload is left in the rclone cache and completes on a later write; Helix never deletes local data during unmount. If Helix crashed earlier, the next mount kills leftover `rclone.exe` processes whose command line matches this app's loopback WebDAV remote and Helix cache directory; other rclone mounts are untouched. Uninstalling Helix does **not** remove WinFsp, because other apps (rclone, SSHFS-Win) may share the driver; removing a kernel driver without asking would be worse than leaving it.

### Bundling and licensing

`npm run vendor` (`scripts/fetch-vendor.mjs`) downloads the pinned rclone 1.75.2 zip and WinFsp 2.1.25156 MSI, verifies both against the vendors' published SHA-256 hashes, and writes them to `packages/desktop/resources/vendor`. electron-builder packs them into the NSIS installer as `resources\vendor`; `build/installer.nsh` runs
`msiexec /i "<install>\resources\vendor\winfsp.msi" /qn /norestart` during setup. The installer is `perMachine` and one-click, so Windows shows a single UAC prompt for the Helix install and the driver arrives with it. A Helix user never sees WinFsp, rclone or a separate driver step.

- **rclone** is MIT licensed; redistribution with a copyright notice is allowed.
- **WinFsp** is GPLv3 with a FLOSS-only exception. Shipping it inside a proprietary, paid Helix build requires a WinFsp commercial licence from <https://winfsp.dev>, or publishing Helix under a GPL-compatible licence. This is a business decision, not a technical one; development builds on your own PCs are unaffected. Do not sell the bundled installer until this is settled.

### Verification status

Driver mode is **not yet verified end to end on this host**: WinFsp is not installed here and the build shell is not elevated, so the silent driver install and a real mount could not be exercised. What was verified against the bundled rclone 1.75.2 binary:

- `mount` accepts every flag used (`--volname`, `--vfs-cache-mode`, `--vfs-cache-max-size`, `--dir-cache-time`, `--attr-timeout`, `--cache-dir`, `--log-file`).
- The on-the-fly remote `":webdav,url='http://127.0.0.1:<port>/<token>/',vendor=other:"` parses and issues `PROPFIND` to exactly that URL.
- `rclone about` on the same remote performs a `PROPFIND`, which is the call that feeds WinFsp's total/free numbers.
- The NSIS include is compiled into `Helix-Setup-0.1.0.exe` (an intentionally invalid directive proved the file is read).

The first real check is to run the installer on a PC, mount, and compare Explorer's drive size with Settings → **Windows File Explorer drive**. Until that is done, the driver path should be described as implemented but untested end to end.

## Explorer name and icon

Windows lets a drive letter carry its own label and icon without a driver or administrator rights (these values are per-user). When Helix mounts a letter it writes:

- `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\<letter>\DefaultLabel` = the group name plus the group's usable capacity, for example `helix - 5 GB` (just the group name, or "Helix Drive", when the group has no capacity yet).
- `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\<letter>\DefaultIcon` = the bundled multi-size `helix-drive.ico`, so the icon stays sharp from 16 px to 256 px.
- In the WebDAV fallback only, `HKCU\...\Explorer\MountPoints2\<escaped share>\_LabelFromReg` = the same label. Explorer keys a WebDAV share twice, once with the `DavWWWRoot` segment and once without, and the visible drive name comes from the key without it. Both are written.

The label must be in place **before** the mount is created: Explorer reads it while creating the drive entry, and a label written afterwards leaves the raw token name cached until a remount. Verified end to end on Windows 10: a temp group named "Family Drive" mounted as `Family Drive (Z:)` in This PC. All keys are removed when the drive is unmounted. The size in the label is the value at mount time; changing the contribution takes effect the next time the drive is mounted (or the app restarts).

In driver mode the letter appears under **Devices and drives** next to local disks, like Google Drive. The WebDAV fallback letter appears under **Network locations**, because MiniRedir is a network redirector. The label, icon and behaviour are the same once you are inside the drive.

## Setup

**Driver mode (installed Helix).** Run `Helix-Setup-<version>.exe` once. It installs Helix and the bundled driver together (one UAC prompt); nothing else is installed by hand. Then open Helix Settings → **Windows File Explorer drive**, choose a free letter and select **Mount now**. Enable **Mount on start** and save to repeat the mount on later launches. Use **Open in Explorer** to open the drive; **Unmount** removes it. The WebClient service is not used in this mode.

The installed app keeps group data in `%APPDATA%\Helix\helix`; a dev checkout (`npm start`) keeps it in `%APPDATA%\@helix\desktop\helix`. To carry a group from a dev build into the installed app, close both, copy that `helix` folder into the other location, then start the installed Helix.

**WebDAV fallback (dev build, or driver unavailable).** In Windows Services (`services.msc`), confirm **WebClient** is installed and running. Helix reports its status but does not start services or change their startup mode. Then mount from Settings as above.

If Windows refuses the WebDAV mapping (including system error 1223, which means the connection request was canceled), read the error shown in Helix and use **Open in Helix Files**. The probe in `scripts/mount-probe.js` is the authoritative check for whether this Windows build can enumerate the WebDAV letter.

## Verified on this host

A fresh-port probe on Windows 10 (19045) with the WebClient service running maps the drive through `net use`, then lists it:

- `dir <letter>\` lists the seeded folder, exit code 0.
- `dir <letter>\Seeded` lists `readme.txt` (6 bytes), exit code 0.
- `type <letter>\Seeded\readme.txt` prints the file contents, exit code 0.

The redirector sends `PROPFIND Depth: 1` and the server answers `207` within milliseconds. The mapped remote name is `\\127.0.0.1@<port>\DavWWWRoot\Helix Drive\<token>`; the group name contains a space, so the mount helper parses the remote name to the end of the `net use` line instead of on the first space.

Branding and cleanup were verified the same way: while mounted, `DriveIcons\Z` contains `DefaultLabel = Helix Drive` (with a contribution: `helix - 10 GB`) and `DefaultIcon = ...\helix-drive.ico,0`, and `MountPoints2\##127.0.0.1@...` contains `_LabelFromReg`; after unmounting, those keys are gone. With a temp group named "Family Drive", Windows' own shell listed the drive as `Family Drive (Z:)`; with a 10 GB offer it listed `helix - 10 GB (Z:)`. A simulated crash (server stopped without unmounting) leaves a disconnected `net use` entry, and the next startup cleanup removes it through the `WScript.Network` fallback, leaving the `net use` list empty.

## Known Windows limitations

- The WebClient redirector is strict. Responses without a `Content-Length` are sent chunked by Node, and MiniRedir then waits for the terminating chunk until its 60 s receive timeout; body-less replies therefore carry an explicit `Content-Length: 0`. `iscollection` is emitted in the Microsoft `Z:` namespace, and `creationdate` is RFC 3339 without fractional seconds and never the 1970 epoch era.
- Folders with many entries open slowly because Windows issues one `PROPFIND` round trip per entry. This is a redirector property, not a Helix delay; the in-app Files view does not pay it.
- Do not touch the UNC path before `net use`. A failed earlier probe makes WebClient cache a negative result for that `127.0.0.1@port` pair, after which the mount fails with system error 67 until the cache expires.
- A probe that hosts the WebDAV server and runs `dir` in the same Node process must spawn the child asynchronously. `execSync`/`spawnSync` block the process's event loop, so the server cannot answer the redirector and `dir` appears to show an empty drive. This was the original cause of the "drive mounts but lists nothing" report.
- A mapping whose server has stopped cannot always be removed with `net use X: /delete`; Windows answers with system error 67 because it still tries to reach the dead WebDAV host. Helix falls back to `WScript.Network.RemoveNetworkDrive`, which drops the dead entry without contacting it. On every mount Helix also clears leftover loopback mappings from earlier runs, so dead red "disconnected" icons do not pile up in This PC.
- A red capacity bar under a mapped drive means the mapping is disconnected, or the local volume behind the redirector is nearly full. It does not mean the drive shares space with C:.
- **The capacity bar in the WebDAV fallback cannot show Helix's quota.** The server reports the group's logical usage as RFC 4331 `DAV:quota-used-bytes` / `DAV:quota-available-bytes`, but the Windows WebDAV redirector ignores them and answers `GetDiskFreeSpaceEx` with the local volume. Measured on Windows 10 19045 with a 10 GB contribution and replication factor 2: the server answered `703` used and `5,366,611,588` available, while `Get-PSDrive H:` reported `Used = 246,181,998,592`, `Free = 15,040,864,256` — identical to `C:`. No server-side value can change that bar. Driver mode (above) exists precisely to fix this: WinFsp accepts the quota rclone reads from the server. In fallback mode the drive label carries the group's usable size and Settings → **Windows File Explorer drive** shows offered, stored-here and group-free bytes.
- The desktop app physically reserves the unused contribution under the selected storage folder in a hidden `.helix-reservation` directory. When group chunks arrive, Helix releases matching reserved bytes before writing the encrypted chunks. This reduces free space on the selected local volume; an empty folder still represents 0 B of group file content.
- The storage folder must never be the mapped Helix letter. An earlier build offered it in the storage picker because the WebDAV redirector reports the local volume's size through `fs.statfs`; choosing it made the chunk store create its folders inside the group drive. Helix now asks Windows for fixed local disks (`Win32_LogicalDisk DriveType=3`) and refuses network mappings, USB media, optical drives and its own mount for storage, in the picker and in the main-process validation.
- On Windows, onboarding lets a member select a mounted local volume; Helix creates `Helix Storage/<group-id>` itself. Settings can change the volume before this PC has stored chunks, cache data, staging data, or active transfers. The current storage backend accepts one local volume per group. Multi-volume contribution and multiple independent Helix drives need backend support that this version does not have.
- In the WebDAV fallback, Windows may cap a single transfer at about 50 MB. Helix does not silently change the machine-wide registry setting needed to raise that limit. Driver mode does not use MiniRedir and is not subject to that cap.
- The listener binds only to `127.0.0.1`; the WebDAV mount is local to this PC. This drive mapping does not make the group available over the internet. Peer storage uses separate Helix connections; see [LAN and WAN sharing](network-sharing.md) for the relay-server requirement.
- The in-app Files view remains the fallback for any Windows build where the redirector misbehaves.

## Diagnostics

`scripts/mount-probe.js` creates a temporary group with a seeded folder and file, starts WebDAV on a fresh OS-assigned port, mounts only a currently free drive letter with the Helix label and icon, and runs `dir` and `type` checks. It prints the `DriveIcons` registry values while mounted and confirms they are gone after unmounting. It never probes the UNC path before `net use`. To avoid replacing any existing mapping, the script defaults to the last currently free drive letter; set `HELIX_PROBE_LETTER` only to a letter you have confirmed is free. It unmounts and deletes temporary data when complete. The `dir`/`type` children are spawned asynchronously on purpose: a synchronous child would block the event loop that serves the WebDAV requests and the probe would report an empty drive.

On 2026-10-30, a fresh rerun in the automated desktop session could not complete the mapping: `net use` asked for a username for `127.0.0.1` in its hidden console, then returned system error 1223 when no interactive input was available. Supplying an explicit anonymous identity returned error 1244 before the server received a request, so that workaround was removed. The run saw `OPTIONS 200` and `PROPFIND 207`, but no drive letter was established; `dir` and `type` therefore were not verified in this rerun. No Windows service, registry, firewall, or router settings were changed. In this session use the in-app Files page as the working fallback; the earlier successful drive listing remains historical evidence, not a result of this rerun.
