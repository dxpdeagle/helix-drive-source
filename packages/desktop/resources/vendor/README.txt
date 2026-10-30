The installed Helix app loads its drive engine from this folder.

`npm run vendor` (scripts/fetch-vendor.mjs) downloads and checksum-verifies:

  rclone.exe   MIT licence; speaks WebDAV to Helix's loopback server and passes
               the group's size and free space to the filesystem driver.
  winfsp.msi   WinFsp; Helix's installer runs it silently so users never install
               a driver separately.

Both are packed into Helix-Setup-<version>.exe by electron-builder. Neither file
is committed; run `npm run vendor` before `npm run dist`.

WinFsp is GPLv3 with a FLOSS-only exception. A paid, closed-source Helix build
must obtain a WinFsp commercial licence (https://winfsp.dev) or ship Helix under
a GPL-compatible licence. Development builds are unaffected.
