/**
 * Driver-backed Helix drive.
 *
 * Windows' built-in WebDAV redirector draws a mapped drive's size bar from the
 * local volume, so it always shows the host disk (see docs/windows-drive.md).
 * A filesystem driver can report its own size instead. Helix bundles rclone
 * (MIT) and its own installer installs WinFsp silently; rclone talks WebDAV to
 * the loopback server and passes the group's quota through to WinFsp, so
 * Explorer shows the group's used and free space rather than C:.
 *
 * The `net use` mapping in @helix/webdav stays as the fallback for PCs where
 * the driver cannot load.
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { brandDriveLetter, unbrandDriveLetter } from '@helix/webdav';

const runFile = promisify(execFile);
const MOUNT_TIMEOUT_MS = 20_000;
const LETTER = /^[D-Z]$/;

export interface DriverAvailability {
  available: boolean;
  detail: string;
}

function vendorDir(): string {
  // Packaged builds keep the binaries in resources/vendor; a dev checkout has
  // them in packages/desktop/resources/vendor once `npm run vendor` has run.
  return app.isPackaged
    ? path.join(process.resourcesPath, 'vendor')
    : path.resolve(app.getAppPath(), 'resources', 'vendor');
}

export function driverExecutable(): string | null {
  const file = path.join(vendorDir(), 'rclone.exe');
  return fs.existsSync(file) ? file : null;
}

/**
 * WinFsp ships `winfsp-x64.dll` with the driver binaries. rclone loads it from
 * the install directory recorded in the registry, so its presence is the
 * signal that a driver-backed mount can start.
 */
export function winFspInstalled(): boolean {
  if (process.platform !== 'win32') return false;
  const roots = [
    process.env.ProgramFiles ?? 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    process.env.SystemRoot ?? 'C:\\Windows',
  ];
  return roots.some((root) => {
    const bin = path.join(root, 'WinFsp', 'bin', 'winfsp-x64.dll');
    const sys = path.join(root, 'System32', 'winfsp-x64.dll');
    return fs.existsSync(bin) || fs.existsSync(sys);
  });
}

export function driverAvailability(): DriverAvailability {
  if (process.platform !== 'win32') {
    return { available: false, detail: 'The Helix drive is only available on Windows.' };
  }
  if (!winFspInstalled()) {
    return {
      available: false,
      detail:
        'The Helix filesystem driver is not installed on this PC, so Helix fell back to the Windows WebDAV mapping.',
    };
  }
  if (!driverExecutable()) {
    return {
      available: false,
      detail: 'The bundled drive engine (rclone.exe) is missing from this Helix build, so Helix fell back to the WebDAV mapping.',
    };
  }
  return {
    available: true,
    detail:
      'The Helix drive runs on the bundled filesystem driver, so Explorer shows the group\'s own used and free space instead of this PC\'s disk.',
  };
}

function normaliseLetter(letter: string): string {
  const trimmed = letter.trim().replace(/:$/, '').toUpperCase();
  if (!LETTER.test(trimmed)) throw new Error(`"${letter}" is not a usable drive letter.`);
  return `${trimmed}:`;
}

/**
 * A crash or a forced quit can leave rclone holding the drive letter while the
 * Helix app is gone. Only Helix's own loopback mounts are matched (the WebDAV
 * remote plus the Helix cache directory); any other rclone mount is untouched.
 */
export async function cleanupStaleDriverMounts(): Promise<number> {
  if (process.platform !== 'win32' || !winFspInstalled()) return 0;
  let stdout = '';
  try {
    ({ stdout } = await runFile(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" | Where-Object { $_.CommandLine -like '*:webdav*127.0.0.1*' -and $_.CommandLine -like '*helix*' } | Select-Object -ExpandProperty ProcessId",
      ],
      { windowsHide: true, timeout: 20_000 },
    ));
  } catch {
    return 0;
  }
  let killed = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const pid = line.trim();
    if (!/^\d+$/.test(pid)) continue;
    await runFile('taskkill.exe', ['/PID', pid, '/T', '/F'], { windowsHide: true, timeout: 10_000 })
      .then(() => {
        killed += 1;
      })
      .catch(() => undefined);
  }
  return killed;
}

function cacheSize(cacheLimitBytes: number): string {
  const mib = Math.max(256, Math.round(cacheLimitBytes / 1024 ** 2));
  return `${mib}M`;
}

/** The drive label Explorer shows; Windows caps volume labels at 32 chars. */
function volumeName(label: string): string {
  return (label || 'Helix Drive').slice(0, 32);
}

export class DriverMount {
  private child: ChildProcess | null = null;
  private letter: string | null = null;
  private readonly tail: string[] = [];

  constructor(
    private readonly options: {
      cacheDir: string;
      logFile: string;
      cacheLimitBytes: number;
      log?: (line: string) => void;
    },
  ) {}

  get mountedLetter(): string | null {
    return this.child ? this.letter : null;
  }

  isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null);
  }

  async mount(opts: { letter: string; url: string; label: string; iconPath?: string }): Promise<string> {
    if (process.platform !== 'win32') throw new Error('The Helix drive is only available on Windows.');
    if (this.child) throw new Error('The Helix drive is already mounted.');
    const availability = driverAvailability();
    if (!availability.available) throw new Error(availability.detail);
    const rclone = driverExecutable();
    if (!rclone) throw new Error('The bundled drive engine is missing.');

    const letter = normaliseLetter(opts.letter);
    const url = opts.url.endsWith('/') ? opts.url : `${opts.url}/`;
    await fsp.mkdir(this.options.cacheDir, { recursive: true });
    await fsp.mkdir(path.dirname(this.options.logFile), { recursive: true });

    // Explorer reads the icon and label when it draws the drive, so branding is
    // written before the mount appears. rclone's --volname covers the volume
    // name; the registry values cover the This PC icon and display name.
    await brandDriveLetter(letter, opts.label, opts.iconPath);

    const remote = `:webdav,url='${url}',vendor=other:`;
    const args = [
      'mount',
      remote,
      letter,
      '--volname',
      volumeName(opts.label),
      '--vfs-cache-mode',
      'writes',
      '--vfs-cache-max-size',
      cacheSize(this.options.cacheLimitBytes),
      '--cache-dir',
      this.options.cacheDir,
      '--dir-cache-time',
      '2s',
      '--attr-timeout',
      '1s',
      '--log-level',
      'ERROR',
      '--log-file',
      this.options.logFile,
    ];

    this.tail.length = 0;
    const child = spawn(rclone, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    this.letter = letter;
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.tail.push(line.trim());
        if (this.tail.length > 12) this.tail.shift();
        this.options.log?.(`[fsp] ${line.trim()}`);
      }
    });
    child.once('exit', (code) => {
      this.options.log?.(`[fsp] rclone exited with code ${code}`);
      if (this.child === child) {
        this.child = null;
        this.letter = null;
      }
    });

    const ready = await this.waitReady(letter, child);
    if (!ready) {
      await this.stopChild(child);
      await unbrandDriveLetter(letter).catch(() => undefined);
      const detail = this.tail.slice(-4).join(' ');
      throw new Error(
        `The Helix drive driver could not start${detail ? `: ${detail}` : '.'} Helix will use the Windows WebDAV mapping instead.`,
      );
    }
    this.options.log?.(`[fsp] mounted ${letter} through WinFsp`);
    return letter;
  }

  private async waitReady(letter: string, child: ChildProcess): Promise<boolean> {
    const deadline = Date.now() + MOUNT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return false;
      try {
        const stat = await fsp.stat(`${letter}\\`);
        if (stat.isDirectory()) return true;
      } catch {
        // The mount point is not answering yet; WinFsp may still be starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }

  async unmount(): Promise<void> {
    const child = this.child;
    const letter = this.letter;
    this.child = null;
    this.letter = null;
    if (child) await this.stopChild(child);
    if (letter) {
      await unbrandDriveLetter(letter).catch(() => undefined);
      // Give WinFsp a moment to release the letter so a remount can reuse it.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          await fsp.stat(`${letter}\\`);
          await new Promise((resolve) => setTimeout(resolve, 150));
        } catch {
          break;
        }
      }
    }
  }

  private async stopChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || !child.pid) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // A plain taskkill asks the process to close, which lets rclone flush the
    // VFS write cache. A stuck mount is force-killed after a short wait.
    await runFile('taskkill.exe', ['/PID', String(child.pid), '/T'], { windowsHide: true, timeout: 10_000 }).catch(
      () => undefined,
    );
    const closed = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4_000)),
    ]);
    if (!closed) {
      await runFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      }).catch(() => undefined);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 4_000))]);
    }
  }
}
