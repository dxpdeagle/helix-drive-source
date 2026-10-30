/**
 * Fetches the two binaries that make the driver-backed Helix drive work, and
 * verifies them against the official SHA-256 hashes.
 *
 *   rclone.exe   MIT licence, speaks WebDAV to the loopback server and passes
 *                the group's quota to the filesystem driver.
 *   winfsp.msi   The filesystem driver itself. Helix's installer runs this MSI
 *                silently, so a Helix user never installs anything separately.
 *
 * Run with `npm run vendor` before `npm run dist`. The files land in
 * packages/desktop/resources/vendor and are packed into the installer.
 *
 * LICENCE NOTE: WinFsp is GPLv3 with a FLOSS-only exception. Shipping it inside
 * a proprietary Helix build requires a WinFsp commercial licence from
 * https://winfsp.dev (or publishing Helix under a GPL-compatible licence).
 * Development and testing builds on your own PCs are unaffected.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, copyFile, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(root, 'packages', 'desktop', 'resources', 'vendor');

const RCLONE = {
  version: '1.75.2',
  url: 'https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-windows-amd64.zip',
  sha256: '8a9db2bad1dc79a65b3348fd857069598e2aab7cf4d118b77b1df23055aff818',
  member: 'rclone-v1.75.2-windows-amd64/rclone.exe',
};

const WINFSP = {
  version: '2.1.25156',
  url: 'https://github.com/winfsp/winfsp/releases/download/v2.1/winfsp-2.1.25156.msi',
  sha256: '073a70e00f77423e34bed98b86e600def93393ba5822204fac57a29324db9f7a',
};

const force = process.argv.includes('--force');

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (${res.status}) for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function verify(name, buffer, expected) {
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== expected) {
    throw new Error(`${name} failed its SHA-256 check.\n  expected ${expected}\n  actual   ${actual}\nRefusing to bundle an unverified binary.`);
  }
}

async function main() {
  await mkdir(targetDir, { recursive: true });
  const manifestPath = path.join(targetDir, 'vendor.json');
  if (!force && (await exists(path.join(targetDir, 'rclone.exe'))) && (await exists(path.join(targetDir, 'winfsp.msi')))) {
    console.log(`Vendor files already present in ${targetDir}. Use --force to refresh.`);
    return;
  }

  const temp = await mkdtemp(path.join(tmpdir(), 'helix-vendor-'));
  try {
    console.log(`Downloading rclone v${RCLONE.version}...`);
    const zip = await download(RCLONE.url);
    verify('rclone zip', zip, RCLONE.sha256);
    const zipPath = path.join(temp, 'rclone.zip');
    await writeFile(zipPath, zip);
    const unpacked = path.join(temp, 'rclone');
    await run('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${unpacked}' -Force`,
    ]);
    await copyFile(path.join(unpacked, ...RCLONE.member.split('/')), path.join(targetDir, 'rclone.exe'));

    console.log(`Downloading WinFsp ${WINFSP.version}...`);
    const msi = await download(WINFSP.url);
    verify('WinFsp MSI', msi, WINFSP.sha256);
    await writeFile(path.join(targetDir, 'winfsp.msi'), msi);

    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          fetchedAt: new Date().toISOString(),
          rclone: { version: RCLONE.version, url: RCLONE.url, sha256: RCLONE.sha256, license: 'MIT' },
          winfsp: {
            version: WINFSP.version,
            url: WINFSP.url,
            sha256: WINFSP.sha256,
            license: 'GPLv3 with FLOSS exception; commercial licence required for proprietary distribution',
          },
        },
        null,
        2,
      )}\n`,
    );
    const exe = await stat(path.join(targetDir, 'rclone.exe'));
    console.log(`rclone.exe ${Math.round(exe.size / 1024 / 1024)} MB and winfsp.msi written to ${targetDir}`);
    console.log('Reminder: a paid, closed-source Helix build needs a WinFsp commercial licence.');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
