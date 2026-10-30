/**
 * Mapping the Helix drive to a Windows drive letter.
 *
 * This uses the WebDAV redirector that ships with Windows (the "WebClient"
 * service), driven through `net use`. No driver is installed and nothing in the
 * registry is changed by default; the only system interaction is the same one a
 * user performs with Explorer's "Map network drive" dialog.
 *
 * Firewall: none of this needs an inbound rule. The WebDAV listener binds to
 * 127.0.0.1, so Windows never prompts. The peer-to-peer listener is separate
 * and documented in SETUP.md.
 */

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(exec);
const runFile = promisify(execFile);

export interface MountResult {
  letter: string;
  url: string;
}

export class MountError extends Error {
  constructor(
    message: string,
    readonly remedy?: string,
  ) {
    super(message);
    this.name = 'MountError';
  }
}

const LETTER = /^[D-Z]:?$/i;

function normaliseLetter(letter: string): string {
  if (!LETTER.test(letter.trim())) {
    throw new MountError(
      `"${letter}" is not a usable drive letter.`,
      'Pick a letter from D: to Z: that is not already in use.',
    );
  }
  return `${letter.trim().replace(':', '').toUpperCase()}:`;
}

/** Windows services Helix depends on, and whether they are actually running. */
export interface WebClientStatus {
  installed: boolean;
  running: boolean;
  startType?: string;
  detail: string;
}

export async function webClientStatus(): Promise<WebClientStatus> {
  if (process.platform !== 'win32') {
    return { installed: false, running: false, detail: 'Drive mapping is only available on Windows.' };
  }
  try {
    const { stdout } = await run(
      'powershell -NoProfile -NonInteractive -Command "Get-Service WebClient | Select-Object Status,StartType | ConvertTo-Json -Compress"',
      { windowsHide: true, timeout: 20_000 },
    );
    const parsed = JSON.parse(stdout.trim()) as { Status?: number | string; StartType?: number | string };
    const status = String(parsed.Status ?? '');
    const running = status === '4' || status.toLowerCase() === 'running';
    return {
      installed: true,
      running,
      startType: String(parsed.StartType ?? ''),
      detail: running
        ? 'The Windows WebClient service is running, so a drive letter can be mapped.'
        : 'The Windows WebClient service is installed but stopped. Start it manually in Services before mounting; Helix will not change Windows services.',
    };
  } catch {
    return {
      installed: false,
      running: false,
      detail:
        'The Windows WebClient service was not found. This usually means the "WebDAV Redirector" feature is not installed (it is missing from Windows Server by default).',
    };
  }
}

/**
 * Starts WebClient if it is stopped. This changes the state of a Windows
 * service, so it is deliberately a separate, explicit step that the app
 * surfaces to the user rather than something done silently at startup.
 */
export async function startWebClient(): Promise<boolean> {
  try {
    await run('powershell -NoProfile -NonInteractive -Command "Start-Service WebClient"', {
      windowsHide: true,
      timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

/** Drive letters that are free right now. */
export async function availableLetters(): Promise<string[]> {
  const used = new Set<string>();
  try {
    const { stdout } = await run(
      'powershell -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_LogicalDisk | ForEach-Object DeviceID) -join \',\'"',
      { windowsHide: true, timeout: 20_000 },
    );
    for (const name of stdout.trim().split(',')) {
      if (/^[A-Z]:$/i.test(name.trim())) used.add(name.trim().toUpperCase());
    }
  } catch (error) {
    throw new MountError(
      `Helix could not check which Windows drive letters are occupied: ${messageOf(error).trim()}`,
      'Try mounting again. Helix will not choose a drive letter until Windows confirms it is free.',
    );
  }
  return freeDriveLetters(used);
}

/** Pure selection helper so drive-letter collision handling can be checked off Windows. */
export function freeDriveLetters(usedLetters: Iterable<string>): string[] {
  const used = new Set([...usedLetters].map((letter) => letter.trim().replace(/:?$/, ':').toUpperCase()));
  const out: string[] = [];
  for (let code = 'D'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
    const letter = `${String.fromCharCode(code)}:`;
    if (!used.has(letter)) out.push(letter);
  }
  return out;
}

/** Keep a preferred letter when free; otherwise choose a verified free one. */
export function selectFreeDriveLetter(preferred: string, available: readonly string[]): string {
  const free = new Set(available.map((letter) => normaliseLetter(letter)));
  let wanted: string | null = null;
  try { wanted = normaliseLetter(preferred); } catch { /* Fall back to a verified free letter. */ }
  if (wanted && free.has(wanted)) return wanted;
  const letters = Array.from({ length: 23 }, (_, index) => `${String.fromCharCode('D'.charCodeAt(0) + index)}:`);
  const start = wanted ? (wanted.charCodeAt(0) - 'D'.charCodeAt(0) + 1) % letters.length : 0;
  for (let offset = 0; offset < letters.length; offset += 1) {
    const candidate = letters[(start + offset) % letters.length];
    if (free.has(candidate)) return candidate;
  }
  throw new MountError(
    'No free Windows drive letters are available for the Helix Explorer mount.',
    'The drive is still available inside Helix. Free a letter from D: to Z: and try mounting again.',
  );
}

/** What `letter` is currently mapped to, if anything. */
export async function currentMapping(letter: string): Promise<string | null> {
  const target = normaliseLetter(letter);
  try {
    const { stdout } = await run(`net use ${target}`, { windowsHide: true, timeout: 20_000 });
    // Group names contain spaces ("Helix Drive"), so the remote name must run
    // to the end of the line. The "Remote name" label itself is localised in
    // non-English Windows, so fall back to the first UNC-looking value.
    const labelled = /Remote name[^\r\n]*?(\S.*?)\s*$/im.exec(stdout);
    if (labelled) return labelled[1].trim();
    const uncLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('\\\\'));
    if (uncLine) return uncLine;
    return stdout.includes(target) ? 'unknown' : null;
  } catch {
    return null;
  }
}

export function davUncPath(url: string): string {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(endpoint.hostname)) {
    throw new MountError('Helix only maps a local HTTP WebDAV endpoint.', 'Restart Helix and try mounting again.');
  }
  const port = endpoint.port ? `@${endpoint.port}` : '';
  let pathSegments: string[];
  try {
    pathSegments = endpoint.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new MountError('The Helix drive URL contains an invalid encoded path.');
  }
  if (pathSegments.some((segment) => segment === '.' || segment === '..' || /[\\/\u0000]/.test(segment))) {
    throw new MountError('The Helix drive URL contains an unsafe path segment.');
  }
  const pathPart = pathSegments.join('\\');
  return `\\\\${endpoint.hostname}${port}\\DavWWWRoot${pathPart ? `\\${pathPart}` : ''}`;
}

export interface MountOptions {
  letter: string;
  url: string;
  /** Replace an existing mapping on that letter if it points at Helix. */
  replace?: boolean;
  /** Label shown under This PC, for example the group name. */
  label?: string;
  /** Absolute path to the .ico Explorer should show for the drive letter. */
  iconPath?: string;
}

export async function mountDrive(opts: MountOptions): Promise<MountResult> {
  if (process.platform !== 'win32') {
    throw new MountError('Drive mapping is only available on Windows.');
  }
  const letter = normaliseLetter(opts.letter);

  const remote = davUncPath(opts.url);
  const existing = await currentMapping(letter);
  if (existing && existing !== 'unknown') {
    if (existing.toLowerCase() === remote.toLowerCase()) return { letter, url: opts.url };
    // Only ever replace a mapping that this app created. Someone else's
    // network drive on the same letter is never disconnected on our behalf.
    const ours = /^\\\\127\.0\.0\.1@\d+\\/i.test(existing);
    if (!opts.replace || !ours) {
      throw new MountError(
        `${letter} is already mapped to ${existing}.`,
        'Choose a different drive letter in Settings, or disconnect that mapping first.',
      );
    }
    await unmountDrive(letter).catch(() => undefined);
  }

  const status = await webClientStatus();
  if (!status.installed) throw new MountError(status.detail);
  if (!status.running) {
    throw new MountError(
      'The Windows WebClient service is stopped. Helix will not start Windows services automatically.',
      'Open Services (services.msc), set WebClient to Manual or Automatic, start it, then mount again. The Helix in-app Files view remains available.',
    );
  }

  // The WebClient redirector expects its DAV UNC form. Mapping an HTTP URL
  // directly can trigger credential UI and leaves the redirector probing `/`
  // while a token-only URL returns 404. The server answers this capability
  // probe without a token but keeps file operations token-scoped. It is
  // loopback-only and the configured port is unique to this Helix run.
  // `/persistent:no` keeps Windows from restoring a mapping to a port that
  // does not exist until Helix starts again.
  // Explorer reads the label when it creates the mapping, so the branding keys
  // are written first; `net use` alone would leave the raw token name cached.
  await brandDrive(letter, remote, opts);
  try {
    await runFile('net.exe', ['use', letter, remote, '/persistent:no'], {
      windowsHide: true,
      timeout: 60_000,
    });
  } catch (err) {
    await unbrandDrive(letter, remote);
    throw new MountError(explainNetUse(err), remedyForNetUse(err));
  }
  return { letter, url: opts.url };
}

/**
 * Explorer lets a drive letter carry its own label and icon without any driver.
 * Writing HKCU\...\Explorer\DriveIcons\<letter> makes the mapped WebDAV letter
 * show the Helix icon and the group name instead of the raw loopback UNC path.
 * Network drives additionally read their display name from MountPoints2, so the
 * same label is written under the share's escaped UNC key.
 */
const DRIVE_ICONS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons';
const MOUNT_POINTS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2';

function shareKey(remote: string): string {
  return remote.replace(/\\/g, '#');
}

/**
 * Explorer and the WebClient redirector key the same share differently: one
 * keeps the DavWWWRoot segment, the other drops it. The label must be written
 * to both or This PC keeps showing the raw token name.
 */
function shareKeys(remote: string): string[] {
  const keys = new Set([shareKey(remote), shareKey(remote.replace(/\\DavWWWRoot(?=\\)/i, ''))]);
  return [...keys];
}

async function reg(args: string[]): Promise<void> {
  await runFile('reg.exe', args, { windowsHide: true, timeout: 15_000 });
}

/**
 * Writes the This PC label and icon for a drive letter. It works for any
 * letter, including one served by a filesystem driver, so the driver-backed
 * mount shares the branding of the WebDAV mapping.
 */
export async function brandDriveLetter(letter: string, label?: string, iconPath?: string): Promise<void> {
  const target = normaliseLetter(letter);
  const base = `${DRIVE_ICONS}\\${target.replace(':', '')}`;
  if (label) {
    await reg(['add', `${base}\\DefaultLabel`, '/ve', '/t', 'REG_SZ', '/d', label, '/f']).catch(
      () => undefined,
    );
  }
  if (iconPath) {
    await reg([
      'add',
      `${base}\\DefaultIcon`,
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      `${iconPath},0`,
      '/f',
    ]).catch(() => undefined);
  }
}

export async function unbrandDriveLetter(letter: string): Promise<void> {
  const target = normaliseLetter(letter);
  await reg(['delete', `${DRIVE_ICONS}\\${target.replace(':', '')}`, '/f']).catch(() => undefined);
}

async function brandDrive(letter: string, remote: string, opts: MountOptions): Promise<void> {
  await brandDriveLetter(letter, opts.label, opts.iconPath);
  if (opts.label) {
    for (const key of shareKeys(remote)) {
      await reg([
        'add',
        `${MOUNT_POINTS}\\${key}`,
        '/v',
        '_LabelFromReg',
        '/t',
        'REG_SZ',
        '/d',
        opts.label,
        '/f',
      ]).catch(() => undefined);
    }
  }
}

async function unbrandDrive(letter: string, remote: string | null): Promise<void> {
  await unbrandDriveLetter(letter);
  if (remote) {
    for (const key of shareKeys(remote)) {
      await reg(['delete', `${MOUNT_POINTS}\\${key}`, '/f']).catch(() => undefined);
    }
  }
}

/** Helix mappings whose loopback port is gone (crashed run, earlier port). */
export interface StaleMapping {
  letter: string;
  remote: string;
}

export async function staleHelixMappings(): Promise<StaleMapping[]> {
  if (process.platform !== 'win32') return [];
  let stdout = '';
  try {
    ({ stdout } = await run('net use', { windowsHide: true, timeout: 20_000 }));
  } catch {
    return [];
  }
  const found: StaleMapping[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    // A live mapping carries a status token ("OK") before the letter; a dead one
    // has an empty status column. The status text is localised, so accept any
    // leading words instead of matching "OK".
    const match = /^\s*(?:.*?\s)?([A-Z]):\s+\\\\127\.0\.0\.1@\d+\\.*$/i.exec(line);
    if (match) found.push({ letter: `${match[1].toUpperCase()}:`, remote: line.trim() });
  }
  return found;
}

/**
 * Removes dead Helix mappings so Explorer stops showing them as disconnected
 * network locations. Only loopback WebDAV remotes are touched; a real network
 * drive on any letter is never disconnected.
 */
export async function disconnectStaleHelixMappings(): Promise<string[]> {
  const removed: string[] = [];
  for (const mapping of await staleHelixMappings()) {
    await unmountDrive(mapping.letter).catch(() => undefined);
    removed.push(mapping.letter);
  }
  return removed;
}

export async function unmountDrive(letter: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const target = normaliseLetter(letter);
  // Capture the share before disconnecting: the MountPoints2 label is keyed by
  // the remote path, which is gone once the mapping is deleted.
  const remote = await currentMapping(target).catch(() => null);
  try {
    await run(`net use ${target} /delete /y`, { windowsHide: true, timeout: 60_000 });
  } catch (err) {
    const text = messageOf(err);
    // "not found" / "not connected" just means we are already where we want to be.
    if (!/2250|not connected|could not be found|cannot find/i.test(text)) {
      // A mapping whose loopback port is gone refuses `net use /delete` with
      // system error 67. The shell COM object can drop it without contacting
      // the server, which is the only way to clear these after a crash.
      const removed = await removeViaShell(target);
      if (!removed) throw new MountError(`Could not disconnect ${target}: ${text.trim()}`);
    }
  }
  await unbrandDrive(target, remote && remote !== 'unknown' ? remote : null);
}

async function removeViaShell(letter: string): Promise<boolean> {
  try {
    await run(
      `powershell -NoProfile -NonInteractive -Command "$n = New-Object -ComObject WScript.Network; $n.RemoveNetworkDrive('${letter}', $true, $true)"`,
      { windowsHide: true, timeout: 30_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Opens the mapped drive (or any path) in File Explorer. */
export async function openInExplorer(target: string): Promise<void> {
  if (process.platform !== 'win32') return;
  // `start` is avoided: explorer.exe takes the path directly and does not need
  // a shell, so nothing here is built from user-controlled string concatenation
  // that a shell would re-interpret.
  const { spawn } = await import('node:child_process');
  spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

/**
 * Windows caps a single WebDAV file transfer at 50 MB by default. The fix is one
 * registry value plus a service restart, which Helix will not do on a user's
 * behalf without being asked.
 */
export const FILE_SIZE_LIMIT_REGISTRY = {
  path: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters',
  value: 'FileSizeLimitInBytes',
  recommended: 0xffffffff,
  command:
    'reg add "HKLM\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters" /v FileSizeLimitInBytes /t REG_DWORD /d 4294967295 /f && net stop WebClient && net start WebClient',
  explanation:
    'Without this change, copying a file larger than about 50 MB onto the mapped drive letter fails with "Error 0x800700DF: The file size exceeds the limit allowed". Files of any size still work from inside the Helix app. Applying it requires an administrator and affects every WebDAV mapping on this PC, not just Helix.',
};

export async function fileSizeLimit(): Promise<number | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await run(
      `reg query "${FILE_SIZE_LIMIT_REGISTRY.path}" /v ${FILE_SIZE_LIMIT_REGISTRY.value}`,
      { windowsHide: true, timeout: 20_000 },
    );
    const match = /FileSizeLimitInBytes\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
    return match ? parseInt(match[1], 16) : null;
  } catch {
    // The value is absent, which means Windows is using its 50 MB default.
    return 50 * 1024 * 1024;
  }
}

function messageOf(err: unknown): string {
  const e = err as { stdout?: string; stderr?: string; message?: string };
  return [e.stdout, e.stderr, e.message].filter(Boolean).join('\n');
}

function explainNetUse(err: unknown): string {
  const text = messageOf(err);
  if (/1223/.test(text)) return 'Windows canceled the WebDAV connection request (system error 1223).';
  if (/1219/.test(text)) return 'Windows already has a conflicting connection to this address.';
  if (/67|network name cannot be found/i.test(text)) {
    return 'Windows could not reach the Helix drive service on this PC.';
  }
  if (/85|local device name is already in use/i.test(text)) {
    return 'That drive letter is already in use.';
  }
  if (/1920|1326|5\b|access is denied/i.test(text)) {
    return 'Windows refused the connection to the Helix drive service.';
  }
  return `Windows could not map the drive: ${text.trim().split('\n').slice(-3).join(' ')}`;
}

function remedyForNetUse(err: unknown): string {
  const text = messageOf(err);
  if (/1223/.test(text)) return 'Check for a Windows or WebClient prompt, then retry. If it repeats, use the Helix Files page while the redirector issue is investigated.';
  if (/85|local device name is already in use/i.test(text)) {
    return 'Pick a different drive letter in Settings.';
  }
  if (/67|network name cannot be found/i.test(text)) {
    return 'Make sure the WebClient service is running, then try mounting again. You can still use the drive inside the Helix app.';
  }
  return 'You can keep working in the Helix app while this is sorted out; the drive letter is only a convenience.';
}
