import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DEFAULT_DISCOVERY_PORT } from './net/discovery';
import { sealWithPassphrase, openWithPassphrase } from './crypto/content';

/**
 * Local, per-PC settings. None of this is replicated to the group: it describes
 * how *this* computer participates, including the folder the member chose and
 * the limit they approved.
 */
export interface LocalProfile {
  version: 1;
  deviceName: string;
  /** Present once this PC has joined or created a group. */
  group?: LocalGroupConfig;
  ui: UiSettings;
}

export interface LocalGroupConfig {
  groupId: string;
  groupName: string;
  /** Folder the member picked. Only this folder is ever used for group data. */
  storageRoot: string;
  /** Bytes the member explicitly approved. Zero means "join but store nothing". */
  contributionBytes: number;
  /** Extra space for cached copies of files read from others. */
  cacheBytes: number;
  /** Member has paused accepting new group data. */
  contributionPaused: boolean;
  tcpPort: number;
  discoveryPort: number;
  lanDiscovery: boolean;
  rendezvous?: string;
  /** Addresses learned from invites and peer gossip, retried on startup. */
  knownPeers: string[];
  joinPending: boolean;
}

export interface UiSettings {
  driveLetter: string;
  mountOnStart: boolean;
  launchAtLogin: boolean;
  minimiseToTray: boolean;
  notifications: {
    transfers: boolean;
    conflicts: boolean;
    offlineHosts: boolean;
    lowStorage: boolean;
    syncFailures: boolean;
  };
  /** 0 means unlimited. Bytes per second, applied to peer transfers. */
  uploadLimitBytesPerSec: number;
  downloadLimitBytesPerSec: number;
  maxParallelTransfers: number;
  theme: 'system' | 'light' | 'dark';
}

export function defaultProfile(deviceName: string): LocalProfile {
  return {
    version: 1,
    deviceName,
    ui: {
      driveLetter: 'H:',
      mountOnStart: true,
      launchAtLogin: false,
      minimiseToTray: true,
      notifications: {
        transfers: true,
        conflicts: true,
        offlineHosts: true,
        lowStorage: true,
        syncFailures: true,
      },
      uploadLimitBytesPerSec: 0,
      downloadLimitBytesPerSec: 0,
      maxParallelTransfers: 4,
      theme: 'system',
    },
  };
}

export function defaultGroupConfig(
  groupId: string,
  groupName: string,
  storageRoot: string,
): LocalGroupConfig {
  return {
    groupId,
    groupName,
    storageRoot,
    contributionBytes: 0,
    cacheBytes: 2 * 1024 * 1024 * 1024,
    contributionPaused: false,
    tcpPort: 0,
    discoveryPort: DEFAULT_DISCOVERY_PORT,
    lanDiscovery: true,
    knownPeers: [],
    joinPending: false,
  };
}

export class ProfileStore {
  constructor(private readonly file: string) {}

  async load(deviceName: string): Promise<LocalProfile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultProfile(deviceName);
      throw error;
    }
    let parsed: LocalProfile;
    try { parsed = JSON.parse(raw) as LocalProfile; }
    catch { throw new Error(`The Helix profile at ${this.file} is invalid JSON. It was preserved; no new profile was written.`); }
    if (!parsed || parsed.version !== 1 || typeof parsed.deviceName !== 'string' || !parsed.ui ||
        (parsed.group !== undefined && (!parsed.group || typeof parsed.group.groupId !== 'string'))) {
      throw new Error(`The Helix profile at ${this.file} has an unsupported or invalid shape. It was preserved.`);
    }
    const base = defaultProfile(deviceName);
    return { ...base, ...parsed, ui: { ...base.ui, ...parsed.ui, notifications: { ...base.ui.notifications, ...parsed.ui.notifications } } };
  }

  async save(profile: LocalProfile): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    await fs.writeFile(temp, JSON.stringify(profile, null, 2), 'utf8');
    await fs.rename(temp, this.file);
  }
}

/** Local registry of independent group drives on this PC. Group data stays in
 * its existing per-group profile, vault and storage folder. */
export interface LocalDriveRecord {
  groupId: string;
  name: string;
  /** "legacy" points at the original v0.1.4 profile without moving its data. */
  storageKey: string;
}

export interface LocalDriveCatalog {
  version: 1;
  activeGroupId?: string;
  drives: LocalDriveRecord[];
}

/** Normalize and validate a user-visible drive name before it is persisted. */
export function normalizeDriveName(input: string): string {
  const name = input.trim().replace(/\s+/g, ' ');
  if (!name || Array.from(name).length > 64 || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
    throw new Error('Drive names must be 1–64 characters and cannot contain Windows path characters.');
  }
  return name;
}

export class DriveCatalogStore {
  constructor(private readonly file: string) {}

  async load(): Promise<LocalDriveCatalog> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, drives: [] };
      }
      throw error;
    }

    const parsed = JSON.parse(raw) as Partial<LocalDriveCatalog>;
    if (parsed.version !== 1 || !Array.isArray(parsed.drives)) {
      throw new Error('The local Helix drives catalog is invalid. It was preserved; no drive data was changed.');
    }
    const seen = new Set<string>();
    const drives = parsed.drives.map((record) => {
      if (!record || typeof record.groupId !== 'string' || !record.groupId ||
          typeof record.name !== 'string' ||
          typeof record.storageKey !== 'string' ||
          !(record.storageKey === 'legacy' || /^[a-f0-9]{64}$/.test(record.storageKey)) ||
          seen.has(record.groupId)) {
        throw new Error('The local Helix drives catalog contains an invalid or duplicate drive entry. It was preserved.');
      }
      try {
        if (normalizeDriveName(record.name) !== record.name) throw new Error('not normalized');
      } catch {
        throw new Error('The local Helix drives catalog contains an invalid drive name. It was preserved.');
      }
      seen.add(record.groupId);
      return { groupId: record.groupId, name: record.name, storageKey: record.storageKey };
    });
    const activeGroupId =
      typeof parsed.activeGroupId === 'string' && seen.has(parsed.activeGroupId)
        ? parsed.activeGroupId
        : undefined;
    return { version: 1, activeGroupId, drives };
  }

  async save(catalog: LocalDriveCatalog): Promise<void> {
    const seen = new Set<string>();
    for (const record of catalog.drives) {
      if (!record.groupId || seen.has(record.groupId) ||
          !(record.storageKey === 'legacy' || /^[a-f0-9]{64}$/.test(record.storageKey)) ||
          normalizeDriveName(record.name) !== record.name) {
        throw new Error('The local Helix drives catalog contains an invalid drive entry. It was not saved.');
      }
      seen.add(record.groupId);
    }
    if (catalog.activeGroupId && !seen.has(catalog.activeGroupId)) {
      throw new Error('The active Helix drive is missing from the catalog. The catalog was not saved.');
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(catalog, null, 2), 'utf8');
    try { await fs.rename(temp, this.file); }
    catch (error) { await fs.rm(temp, { force: true }).catch(() => undefined); throw error; }
  }
}

/**
 * Where private keys live.
 *
 * The desktop app supplies an implementation backed by Windows DPAPI (through
 * Electron's safeStorage), so the keys can only be read by the same Windows
 * user on the same machine. The file-based fallback below exists for headless
 * use and for machines where DPAPI is unavailable; it is clearly weaker and the
 * app says so rather than pretending otherwise.
 */
export interface SecretVault {
  readonly description: string;
  load(): Promise<Record<string, string>>;
  save(secrets: Record<string, string>): Promise<void>;
}

export class FileVault implements SecretVault {
  readonly description =
    'Keys are stored in a file on this PC, protected only by Windows file permissions.';

  constructor(private readonly file: string, private readonly passphrase = 'helix-local-fallback') {}

  async load(): Promise<Record<string, string>> {
    let sealed: Buffer;
    try {
      sealed = await fs.readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try { return JSON.parse(openWithPassphrase(this.passphrase, sealed).toString('utf8')) as Record<string, string>; }
    catch { throw new Error(`The Helix key vault at ${this.file} cannot be decrypted or parsed. It was preserved; no replacement keys were generated.`); }
  }

  async save(secrets: Record<string, string>): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const sealed = sealWithPassphrase(this.passphrase, Buffer.from(JSON.stringify(secrets), 'utf8'));
    const temp = `${this.file}.tmp`;
    await fs.writeFile(temp, sealed, { mode: 0o600 });
    await fs.rename(temp, this.file);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}

export function parseBytes(input: string): number | null {
  const match = /^\s*([0-9]*\.?[0-9]+)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(input);
  if (!match) return null;
  const scale: Record<string, number> = {
    b: 1,
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4,
  };
  return Math.round(Number(match[1]) * (scale[(match[2] ?? 'gb').toLowerCase()] ?? 1));
}
