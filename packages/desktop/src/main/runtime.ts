import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { app, dialog, Notification, nativeImage, shell } from 'electron';
import {
  HelixNode,
  decodeInvite,
  inviteExpired,
  DriveCatalogStore,
  ProfileStore,
  normalizeDriveName,
} from '@helix/core';
import { WebdavServer, mountDrive, unmountDrive, currentMapping, webClientStatus, openInExplorer, davUncPath, disconnectStaleHelixMappings, availableLetters, selectFreeDriveLetter } from '@helix/webdav';
import type {
  Capability,
  DriveEntry,
  DriveSummary,
  GroupSettings,
  LocalDriveCatalog,
  SecretVault,
  StoreUsage,
  TransferProgress,
  UiSettings,
} from '@helix/core';
import type {
  AppInfo,
  CreateGroupParams,
  FileEntry,
  GroupSnapshot,
  JoinParams,
  InvitePreview,
  LocalTransfer,
  MemberView,
  StorageVolume,
  TreeCounts,
  JoinRequestView,
  ActivityItem,
  HelixEvent,
} from '../shared/types';
import { DesktopVault } from './vault';
import { windowIconPng, driveIconPath } from './icons';
import { DriverMount, cleanupStaleDriverMounts, driverAvailability } from './fsp-mount';
import type { WindowTarget } from './window';

const SEGMENT_BYTES = 1024 * 1024; // progress granularity for imports/exports
const PROGRESS_TICK_MS = 150;
const EMPTY_NODE_KEY = '__helix_empty__';
const execFileAsync = promisify(execFile);

function friendlyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** One small tool for the drive's virtual slash paths. */
function joinVirtual(dir: string, name: string): string {
  const cleanDir = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${cleanDir}/${name}`;
}

function virtualName(entry: string): string {
  const clean = entry.replace(/\\/g, '/').replace(/\/+$/, '');
  return clean.split('/').pop() || entry;
}

function virtualParent(entry: string): string {
  const clean = entry.replace(/\\/g, '/').replace(/\/+$/, '');
  const cut = clean.lastIndexOf('/');
  return cut <= 0 ? '/' : clean.slice(0, cut);
}

function logicalDriveBytes(vfs: HelixNode['vfs']): number {
  let total = 0;
  const visit = (directory: string): void => {
    for (const entry of vfs.list(directory)) {
      if (entry.kind === 'file') total += entry.size;
      else visit(entry.path);
    }
  };
  visit('/');
  return total;
}

/**
 * Logical size of the group's drive: what is stored plus what the group can
 * still accept. This is what the driver reports to Explorer as the drive's
 * total, so the label and the size bar agree.
 */
function driveCapacityBytes(node: HelixNode): number {
  return logicalDriveBytes(node.vfs) + node.capacity().usable;
}

/**
 * The drive name carries the capacity the group can actually use. The WebDAV
 * redirector draws the usage bar from the host volume and ignores the quota the
 * server reports (verified on Windows 10 19045); the driver-backed mount in
 * fsp-mount.ts reports the real numbers, and the label matches them in both
 * modes.
 */
function driveLabel(groupName: string, capacityBytes: number): string {
  const name = groupName || 'Helix Drive';
  if (capacityBytes <= 0) return name;
  const gb = capacityBytes / 1024 ** 3;
  return `${name} - ${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

function sanitizedTempName(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || 'file';
}

function deviceLabel(): string {
  return os.hostname().split('.')[0].slice(0, 24) || 'My PC';
}

/** Locally-tracked import/export with pause/cancel the renderer can drive. */
interface LocalItem {
  progress: LocalTransfer;
  paused: boolean;
  cancelled: boolean;
  lastTick: number;
}

/**
 * The bridge between the desktop shell and the core package's HelixNode.
 * One small method per user action; the IPC layer wraps these in result
 * objects and nothing else.
 */
export class HelixRuntime {
  private helixNode?: HelixNode;
  private starting: Promise<void> | null = null;
  private inited: Promise<void> | null = null;
  private catalogStore: DriveCatalogStore | null = null;
  private catalog: LocalDriveCatalog = { version: 1, drives: [] };
  private readonly nodes = new Map<string, HelixNode>();
  private readonly profileStores = new WeakMap<HelixNode, ProfileStore>();
  private readonly vaults = new WeakMap<HelixNode, SecretVault>();
  private workspaceLoaded = false;
  private workspaceLoading: Promise<void> | null = null;
  private activeNodeKey: string = EMPTY_NODE_KEY;
  private profileStore: ProfileStore | null = null;
  private vault: SecretVault | null = null;
  private vaultDescriptionValue = 'Private keys are stored on disk.';
  private readonly dataDir: string;
  private readonly localItems = new Map<string, LocalItem>();
  private cachedIcon: Electron.NativeImage | null = null;
  private webdavServer: WebdavServer | null = null;
  private driver: DriverMount | null = null;
  private driveEngine: 'driver' | 'webdav' = 'webdav';
  private driveNote: string | null = null;
  private mountedDriveLetter: string | null = null;
  private readonly mounts = new Map<string, { server: WebdavServer | null; driver: DriverMount | null; engine: 'driver' | 'webdav'; note: string | null; mountedLetter: string | null }>();

  constructor(
    private readonly target: WindowTarget,
    private readonly appVersion: string,
  ) {
    this.dataDir = path.join(app.getPath('userData'), 'helix', 'data');
  }

  private get helixDir(): string {
    return path.join(app.getPath('userData'), 'helix');
  }

  get tempDir(): string {
    return path.join(this.helixDir, 'tmp');
  }

  // --- lifecycle ---------------------------------------------------------

  /** Create the profile store / vault once, before the node starts. */
  private init(): Promise<void> {
    if (this.inited) return this.inited;
    this.inited = (async () => {
      const vault = new DesktopVault(path.join(this.helixDir, 'secrets.bin'));
      this.vault = vault;
      this.vaultDescriptionValue = vault.description;
      this.profileStore = new ProfileStore(path.join(this.helixDir, 'profile.json'));
      this.catalogStore = new DriveCatalogStore(path.join(this.helixDir, 'drives.json'));
      await fs.mkdir(this.dataDir, { recursive: true });
      this.catalog = await this.catalogStore.load();
      // Non-destructive v0.1.4 migration: keep profile.json and secrets.bin
      // in place and point the catalog at them. Never move the existing store.
      const legacy = await this.profileStore.load(deviceLabel());
      if (legacy.group && !this.catalog.drives.some((d) => d.groupId === legacy.group!.groupId)) {
        this.catalog.drives.push({ groupId: legacy.group.groupId, name: legacy.group.groupName, storageKey: 'legacy' });
        this.catalog.activeGroupId ??= legacy.group.groupId;
        await this.catalogStore.save(this.catalog);
      }
      if (this.catalog.activeGroupId && !this.catalog.drives.some((d) => d.groupId === this.catalog.activeGroupId)) {
        this.catalog.activeGroupId = this.catalog.drives[0]?.groupId;
        await this.catalogStore.save(this.catalog);
      }
    })();
    return this.inited;
  }

  /**
   * Start (or reuse) the node. Safe to call repeatedly and concurrently;
   * failures reset the latch so a later attempt can retry after the cause is
   * fixed (full disk, storage folder lost, undecryptable key store, ...).
   */
  async node(): Promise<HelixNode> {
    await this.init();
    if (this.helixNode) return this.helixNode;
    if (!this.starting) {
      this.starting = (async () => {
        const record = this.catalog.drives.find((d) => d.groupId === this.catalog.activeGroupId);
        const profileStore = record?.storageKey === 'legacy'
          ? this.profileStore!
          : record
            ? new ProfileStore(path.join(this.helixDir, 'drives', record.storageKey, 'profile.json'))
            : this.profileStore!;
        const vault = record?.storageKey === 'legacy'
          ? this.vault!
          : record
            ? new DesktopVault(path.join(this.helixDir, 'drives', record.storageKey, 'secrets.bin'))
            : this.vault!;
        const node = new HelixNode({
          dataDir: this.dataDir,
          profileStore,
          vault,
          appVersion: this.appVersion,
          deviceName: deviceLabel(),
          reserveContribution: true,
        });
        this.wireNode(node);
        await node.start();
        this.profileStores.set(node, profileStore);
        this.vaults.set(node, vault);
        this.helixNode = node;
        this.activeNodeKey = record?.groupId ?? EMPTY_NODE_KEY;
        if (node.profile.group && node.profile.ui.mountOnStart) {
          void this.mountExplorerDrive().catch((err) => {
            this.target.send('ev', { type: 'notice', data: { level: 'warn', message: `Windows drive was not mounted: ${friendlyError(err)}` } });
          });
        }
      })().catch((err) => {
        this.starting = null;
        throw err;
      });
    }
    await this.starting;
    return this.helixNode!;
  }

  async listDrives(): Promise<Array<{ groupId: string; name: string; active: boolean; role: string }>> {
    await this.node();
    return this.catalog.drives.map((drive) => ({
      groupId: drive.groupId, name: drive.name, active: drive.groupId === this.catalog.activeGroupId,
      role: drive.groupId === this.catalog.activeGroupId ? this.helixNode?.state().members.get(this.helixNode.selfId())?.role ?? 'member' : 'member',
    }));
  }

  async selectDrive(groupId: string): Promise<void> {
    if (!this.catalog.drives.some((drive) => drive.groupId === groupId)) throw new Error('That drive is not in this Helix catalog.');
    if (this.catalog.activeGroupId === groupId && this.helixNode) return;
    await this.unmountExplorerDrive().catch(() => undefined);
    await this.helixNode?.stop();
    this.helixNode = undefined;
    this.starting = null;
    this.catalog.activeGroupId = groupId;
    await this.catalogStore!.save(this.catalog);
    const next = await this.node();
    if (next.profile.ui.mountOnStart) await this.mountExplorerDrive().catch(() => undefined);
    this.target.send('ev', { type: 'state' });
  }

  async renameDrive(groupId: string, name: string): Promise<void> {
    const clean = normalizeDriveName(name);
    const drive = this.catalog.drives.find((entry) => entry.groupId === groupId);
    if (!drive) throw new Error('That drive is not in this Helix catalog.');
    drive.name = clean;
    if (groupId === this.catalog.activeGroupId) {
      const node = await this.node();
      if (!node.profile.group) throw new Error('The selected profile has no group.');
      node.profile.group.groupName = clean;
      const store = this.profileStores.get(node) ?? (drive.storageKey === 'legacy' ? this.profileStore : null);
      if (!store) throw new Error('The selected drive profile is unavailable.');
      await store.save(node.profile);
    }
    await this.catalogStore!.save(this.catalog);
  }

  /** Leave a group drive and remove it from this PC's local Drives list.
   * Group data and other members remain; local encrypted chunks are retained. */
  async removeDrive(groupId: string): Promise<void> {
    await this.init();
    if (!this.catalog.drives.some((drive) => drive.groupId === groupId)) {
      throw new Error('That drive is not in this Helix catalog.');
    }
    if (this.catalog.activeGroupId !== groupId) await this.selectDrive(groupId);

    const node = await this.node();
    await this.unmountExplorerDrive();
    await node.leaveGroup({ deleteLocalData: false });
    await node.stop();
    this.helixNode = undefined;
    this.starting = null;

    this.catalog.drives = this.catalog.drives.filter((drive) => drive.groupId !== groupId);
    this.catalog.activeGroupId = this.catalog.drives[0]?.groupId;
    await this.catalogStore!.save(this.catalog);
    this.activeNodeKey = EMPTY_NODE_KEY;

    if (this.catalog.activeGroupId) await this.selectDrive(this.catalog.activeGroupId);
    else this.target.send('ev', { type: 'state' });
  }

  async createDrive(params: CreateGroupParams): Promise<void> {
    const name = normalizeDriveName(params.groupName);
    if (params.displayName.trim().length < 2) throw new Error('Give yourself a name.');
    await this.assertLocalStorageRoot(params.storageRoot);
    await this.ensureStorageCapacity(params.storageRoot, params.contributionBytes);
    const groupId = randomBytes(16).toString('hex');
    const storageKey = createHash('sha256').update(groupId).digest('hex');
    const root = path.join(this.helixDir, 'drives', storageKey);
    const profileStore = new ProfileStore(path.join(root, 'profile.json'));
    const vault = new DesktopVault(path.join(root, 'secrets.bin'));
    const previous = this.helixNode;
    await this.unmountExplorerDrive().catch(() => undefined);
    await previous?.stop();
    const node = new HelixNode({ dataDir: this.dataDir, profileStore, vault, appVersion: this.appVersion, deviceName: deviceLabel(), reserveContribution: true });
    this.wireNode(node);
    await node.start();
    try {
      await node.createGroup({ groupId, groupName: name, displayName: params.displayName.trim(), storageRoot: params.storageRoot, contributionBytes: Math.max(0, Math.round(params.contributionBytes)), rendezvous: params.rendezvous?.trim() || undefined });
    } catch (error) {
      await node.stop();
      this.helixNode = undefined;
      throw error;
    }
    this.helixNode = node;
    this.profileStores.set(node, profileStore);
    this.vaults.set(node, vault);
    this.activeNodeKey = groupId;
    this.catalog.drives.push({ groupId, name, storageKey });
    this.catalog.activeGroupId = groupId;
    await this.catalogStore!.save(this.catalog);
    if (node.profile.ui.mountOnStart) await this.mountExplorerDrive().catch((err) => this.target.send('ev', { type: 'notice', data: { level: 'warn', message: `Drive created; Explorer mount unavailable: ${friendlyError(err)}` } }));
    this.target.send('ev', { type: 'state' });
  }

  async joinDrive(params: JoinParams): Promise<{ status: 'pending' | 'joined'; message: string }> {
    const token = decodeInvite(params.invite.trim());
    if (params.displayName.trim().length < 2) throw new Error('Give yourself a name.');
    await this.assertLocalStorageRoot(params.storageRoot);
    await this.ensureStorageCapacity(params.storageRoot, params.contributionBytes);
    const storageKey = createHash('sha256').update(token.groupId).digest('hex');
    if (this.catalog.drives.some((drive) => drive.groupId === token.groupId)) throw new Error('This drive is already in your Drives list. Select it there.');
    const root = path.join(this.helixDir, 'drives', storageKey);
    await fs.mkdir(root, { recursive: true });
    const profileStore = new ProfileStore(path.join(root, 'profile.json'));
    const vault = new DesktopVault(path.join(root, 'secrets.bin'));
    const previous = this.helixNode;
    await this.unmountExplorerDrive().catch(() => undefined);
    await previous?.stop();
    const node = new HelixNode({ dataDir: this.dataDir, profileStore, vault, appVersion: this.appVersion, deviceName: deviceLabel(), reserveContribution: true });
    this.wireNode(node);
    await node.start();
    try {
      const result = await node.joinWithInvite({ invite: params.invite.trim(), displayName: params.displayName.trim(), storageRoot: params.storageRoot, contributionBytes: Math.max(0, Math.round(params.contributionBytes)) });
      this.helixNode = node;
      this.profileStores.set(node, profileStore);
      this.vaults.set(node, vault);
      this.catalog.drives.push({ groupId: token.groupId, name: token.groupName, storageKey });
      this.catalog.activeGroupId = token.groupId;
      await this.catalogStore!.save(this.catalog);
      if (result.status === 'joined' && node.profile.ui.mountOnStart) await this.mountExplorerDrive().catch(() => undefined);
      this.target.send('ev', { type: 'state' });
      return result;
    } catch (error) { await node.stop(); this.helixNode = undefined; throw error; }
  }

  private wireNode(node: HelixNode): void {
    const send = (event: HelixEvent) => this.target.send('ev', event);
    node.on('state', () => send({ type: 'state' }));
    node.on('peers', () => send({ type: 'peers' }));
    node.on('joinRequest', (request) =>
      send({ type: 'joinRequest', data: { displayName: request.displayName } }),
    );
    node.on('conflict', () => send({ type: 'conflict' }));
    node.on('ready', () => send({ type: 'ready' }));
    node.on('notice', (data: { level: 'info' | 'warn'; message: string }) =>
      send({ type: 'notice', data: { ...data } }),
    );
    node.on('alert', (data: { message: string }) => send({ type: 'alert', data: { ...data } }));
    node.on('transfer', (progress: TransferProgress) =>
      send({ type: 'transfer', data: { ...progress, basis: 'core' } }),
    );
  }

  private async saveNodeProfile(node: HelixNode): Promise<void> {
    const store = this.profileStores.get(node) ?? this.profileStore;
    await store!.save(node.profile);
  }

  // --- app info / native pickers -----------------------------------------

  /** Startup info for the very first render. Never throws to the caller. */
  async info(): Promise<AppInfo> {
    let configured = false;
    let deviceName = '';
    let startupError: string | undefined;
    try {
      const node = await this.node();
      configured = node.isConfigured;
      deviceName = node.profile?.deviceName ?? '';
    } catch (err) {
      startupError = friendlyError(err);
      this.target.send('ev', {
        type: 'alert',
        data: { message: `Helix could not start its data engine: ${startupError}` },
      });
    }
    return {
      appVersion: this.appVersion,
      platform: process.platform,
      configured,
      deviceName,
      vaultDescription: this.vaultDescriptionValue,
    };
  }

  async pickStorageDirectory(): Promise<string | null> {
    const result = await dialog.showOpenDialog(this.target.firstWindow(), {
      title: 'Choose a folder for Helix group data',
      message: 'Only this folder is ever used for group data. Pick a location you keep on.',
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
      buttonLabel: 'Use this folder',
    });
    const dir = result.filePaths[0];
    if (!dir) return null;
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      throw new Error(`Windows refused this folder: ${friendlyError(err)}`);
    }
    return dir;
  }

  async pickFilesToAdd(): Promise<string[]> {
    const result = await dialog.showOpenDialog(this.target.firstWindow(), {
      title: 'Choose files to add to the drive',
      properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
    });
    return result.filePaths;
  }

  // --- onboarding --------------------------------------------------------

  async createGroup(params: CreateGroupParams): Promise<void> {
    const rendezvous = params.rendezvous?.trim() || undefined;
    if (rendezvous && !isValidRendezvousAddress(rendezvous)) throw new Error('Use a TCP host:port or a secure relay URL such as wss://example.onrender.com/relay.');
    await this.createDrive(params);
  }

  async previewInvite(code: string): Promise<InvitePreview> {
    const token = decodeInvite(code);
    return { driveName: token.groupName, pcName: token.inviterName, role: token.role, expiresAt: token.expiresAt, expired: inviteExpired(token) };
  }

  async joinGroup(params: JoinParams): Promise<{ status: 'pending' | 'joined'; message: string }> {
    return this.joinDrive(params);
  }

  async leaveGroup(deleteLocalData: boolean): Promise<void> {
    const node = await this.node();
    await node.leaveGroup({ deleteLocalData });
  }

  // --- dashboard snapshot ------------------------------------------------

  async snapshot(): Promise<GroupSnapshot> {
    const node = await this.node();
    const state = node.state();
    const configured = node.isConfigured;
    const selfId = node.selfId();
    const presence = new Map(node.presence().map((p) => [p.deviceId, p]));

    const members: MemberView[] = [];
    for (const member of state.members.values()) {
      if (member.removedAt) continue;
      const peer = presence.get(member.deviceId);
      members.push({
        deviceId: member.deviceId,
        displayName: member.displayName || 'unnamed PC',
        role: member.role,
        isSelf: member.deviceId === selfId,
        isFounder: state.founder === member.deviceId,
        online: member.deviceId === selfId || peer?.online === true,
        via: peer?.online ? peer.via : undefined,
        rttMs: peer?.rttMs,
        lastSeenAt: peer?.lastSeenAt ?? member.lastSeenAt,
        joinedAt: member.joinedAt,
        contributionBytes: member.contributionBytes,
        storedBytes: member.storedBytes,
        contributionPaused: member.contributionPaused,
        withdrawing: member.withdrawing,
      });
    }

    let counts: TreeCounts = { files: 0, dirs: 0, bytes: 0, trashedCount: 0, conflictCount: 0 };
    let storage: StoreUsage | undefined;
    let settings: GroupSnapshot['settings'];
    let joinRequests: JoinRequestView[] = [];
    let activity: ActivityItem[] = [];
    if (configured) {
      for (const nodeEntry of state.nodes.values()) {
        if (nodeEntry.deletedAt || nodeEntry.purgedAt) continue;
        if (nodeEntry.kind === 'dir') {
          if (nodeEntry.parentId !== null) counts.dirs += 1;
        } else {
          counts.files += 1;
          const version = nodeEntry.currentVersionId
            ? state.versions.get(nodeEntry.currentVersionId)
            : undefined;
          if (version) counts.bytes += version.size;
        }
      }
      counts.trashedCount = node.trash().length;
      counts.conflictCount = node.conflicts().length;
      storage = await node.storageUsage().catch(() => undefined);
      settings = state.settings;
      joinRequests = node.pendingJoinRequests().map(
        (r): JoinRequestView => ({
          deviceId: r.deviceId,
          displayName: r.displayName,
          role: r.role,
          requestedAt: r.requestedAt,
        }),
      );
      activity = node.activity(15).map((a) => ({
        id: a.id,
        at: a.at,
        author: a.author,
        authorName: a.authorName,
        text: a.text,
      }));
    }

    const onlineOthers = members.filter((m) => m.online && !m.isSelf);
    const group = node.groupConfig;

    return {
      now: Date.now(),
      appVersion: this.appVersion,
      platform: process.platform,
      configured,
      vaultDescription: this.vaultDescriptionValue,
      self: {
        deviceId: selfId,
        displayName: node.profile?.deviceName ?? '',
        role: configured ? node.myRole() : 'none',
        capabilities: configured
          ? (['read', 'write', 'delete', 'restore', 'manage_members', 'manage_settings'] as Capability[]).filter(
              (cap) => node.can(cap),
            )
          : [],
      },
      group,
      settings,
      members,
      joinRequests,
      counts,
      capacity: configured
        ? node.capacity()
        : { contributed: 0, used: 0, usable: 0, onlineContributed: 0, replicationFactor: 1 },
      health: configured
        ? node.health()
        : { underReplicated: 0, singleCopy: 0, unreachable: 0, totalChunks: 0 },
      storage,
      peers: {
        totalMembers: members.length,
        onlineCount: members.filter((m) => m.online).length,
        lan: onlineOthers.filter((m) => m.via === 'lan').length,
        direct: onlineOthers.filter((m) => m.via === 'direct').length,
        relay: onlineOthers.filter((m) => m.via === 'relay').length,
        rendezvousConfigured: !!group?.rendezvous,
      },
      activity,
      ui: node.profile?.ui ?? ({} as UiSettings),
    };
  }

  // --- files -------------------------------------------------------------

  private static entryView(entry: DriveEntry): FileEntry {
    return {
      nodeId: entry.nodeId,
      name: entry.name,
      path: entry.path,
      kind: entry.kind,
      size: entry.size,
      createdAt: entry.createdAt,
      modifiedAt: entry.modifiedAt,
      createdByName: entry.createdByName,
      modifiedByName: entry.modifiedByName,
      availability: entry.availability,
      copies: entry.copies,
      hasConflict: entry.hasConflict,
      lockedBy: entry.lockedBy,
      versionCount: entry.versionCount,
      childCount: entry.childCount,
      deletedAt: entry.deletedAt,
      deletedByName: entry.deletedByName,
    };
  }

  async listFiles(pathStr: string): Promise<FileEntry[]> {
    const node = await this.node();
    return node.vfs.list(pathStr).map((e) => HelixRuntime.entryView(e));
  }

  async searchFiles(query: string): Promise<FileEntry[]> {
    const node = await this.node();
    return node.vfs.search(query).map((e) => HelixRuntime.entryView(e));
  }

  async trashList(): Promise<FileEntry[]> {
    const node = await this.node();
    return node.trash().map((e) => HelixRuntime.entryView(e));
  }

  async conflictList(): Promise<
    Array<{
      nodeId: string;
      path: string;
      versions: Array<{ id: string; size: number; createdAt: number; authorName: string }>;
    }>
  > {
    const node = await this.node();
    return node.conflicts().map((c) => ({
      nodeId: c.nodeId,
      path: c.path,
      versions: c.versions.map((v) => ({
        id: v.id,
        size: v.size,
        createdAt: v.createdAt,
        authorName: node.state().members.get(v.author)?.displayName ?? v.author,
      })),
    }));
  }

  async history(
    nodeId: string,
  ): Promise<Array<{ id: string; size: number; createdAt: number; authorName: string; contentHash: string }>> {
    const node = await this.node();
    return node.history(nodeId).map((v) => ({
      id: v.id,
      size: v.size,
      createdAt: v.createdAt,
      authorName: node.state().members.get(v.author)?.displayName ?? v.author,
      contentHash: v.contentHash,
    }));
  }

  async mkdir(parent: string, name: string): Promise<FileEntry> {
    const node = await this.node();
    return HelixRuntime.entryView(await node.vfs.mkdir(joinVirtual(parent, name)));
  }

  async createFile(parent: string, name: string, content: string): Promise<FileEntry> {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 64 * 1024) {
      throw new Error('New file content must be plain text under 64 KB.');
    }
    const node = await this.node();
    const filePath = joinVirtual(parent, name);
    if (node.vfs.exists(filePath)) throw new Error(`"${name}" already exists in this folder.`);
    return HelixRuntime.entryView(await node.vfs.writeFile(filePath, Buffer.from(content, 'utf8')));
  }

  async rename(entryPath: string, newName: string): Promise<FileEntry> {
    const node = await this.node();
    return HelixRuntime.entryView(
      await node.vfs.rename(entryPath, joinVirtual(virtualParent(entryPath), newName), false),
    );
  }

  async move(entryPath: string, destDir: string): Promise<FileEntry> {
    const node = await this.node();
    const target = joinVirtual(destDir, virtualName(entryPath));
    if (node.vfs.exists(target)) {
      throw new Error(`"${virtualName(entryPath)}" already exists in that folder.`);
    }
    return HelixRuntime.entryView(await node.vfs.rename(entryPath, target, true));
  }

  async copyEntry(entryPath: string, destDir: string, newName: string): Promise<FileEntry> {
    const node = await this.node();
    const name = newName.trim();
    const target = joinVirtual(destDir, name);
    if (node.vfs.exists(target)) throw new Error(`"${name}" already exists in that folder.`);
    return HelixRuntime.entryView(await node.vfs.copy(entryPath, target, false));
  }

  async deleteFile(entryPath: string): Promise<void> {
    const node = await this.node();
    await node.vfs.remove(entryPath);
  }

  async restore(nodeId: string): Promise<FileEntry> {
    const node = await this.node();
    return HelixRuntime.entryView(await node.vfs.restore(nodeId));
  }

  async purge(nodeId: string): Promise<void> {
    const node = await this.node();
    await node.vfs.purge(nodeId);
  }

  async revertTo(nodeId: string, versionId: string): Promise<void> {
    const node = await this.node();
    await node.vfs.revertTo(nodeId, versionId);
  }

  async resolveConflict(nodeId: string, keep: string, mode: 'choose' | 'keepBoth'): Promise<void> {
    const node = await this.node();
    await node.vfs.resolveConflict(nodeId, keep, mode);
  }

  /** Stream a file out of the drive to the OS temp dir and open it. */
  async openFile(virtualPath: string): Promise<{ transferId: string }> {
    const node = await this.node();
    const stat = node.vfs.stat(virtualPath);
    if (stat.kind !== 'file') throw new Error('Folders cannot be opened.');
    await fs.mkdir(this.tempDir, { recursive: true });
    const item = this.beginLocalItem('download', virtualPath, stat.nodeId, stat.size);
    const dest = path.join(this.tempDir, `${item.progress.id}_${sanitizedTempName(stat.name)}`);
    void this.streamToFile(node, virtualPath, dest, item, node.state().nodes.get(stat.nodeId))
      .then(() => shell.openPath(dest))
      .catch((err) => this.failLocal(item, friendlyError(err)));
    return { transferId: item.progress.id };
  }

  /** Import files the member picked into the shared tree. */
  async addFiles(dirPath: string, localFiles: string[]): Promise<string[]> {
    const node = await this.node();
    const ids: string[] = [];
    for (const localFile of localFiles) {
      const stat = await fs.stat(localFile);
      const name = path.basename(localFile);
      const item = this.beginLocalItem('upload', joinVirtual(dirPath, name), undefined, stat.size);
      ids.push(item.progress.id);
      void this.importFile(node, dirPath, localFile, name, item).catch((err) =>
        this.failLocal(item, friendlyError(err)),
      );
    }
    return ids;
  }

  private async importFile(
    node: HelixNode,
    dirPath: string,
    localFile: string,
    name: string,
    item: LocalItem,
  ): Promise<void> {
    const writer = await node.vfs.createWriter(joinVirtual(dirPath, name), {
      clientMtime: Date.now(),
    });
    const source = createReadStream(localFile, { highWaterMark: SEGMENT_BYTES });
    try {
      for await (const chunk of source) {
        await this.waitForUnpause(item);
        if (item.cancelled || !item.progress) {
          source.destroy();
          writer.abort();
          break;
        }
        await writer.write(chunk);
        this.tickLocal(item, item.progress.bytesDone + chunk.length);
      }
      if (item.cancelled) {
        // Nothing is published on cancel; any stored-but-uncommitted chunks are
        // unreferenced, so the group's garbage collection reclaims them.
        writer.abort();
        item.progress.state = 'failed';
        item.progress.error = 'cancelled';
        item.progress.updatedAt = Date.now();
        this.emitLocal(item.progress);
        setTimeout(() => this.localItems.delete(item.progress.id), 15_000);
        return;
      }
      await writer.commit();
      this.finishLocal(item, writer.bytesWritten);
      this.target.send('ev', { type: 'state' });
    } finally {
      if (!source.destroyed) source.destroy();
    }
  }

  private async streamToFile(
    node: HelixNode,
    virtualPath: string,
    dest: string,
    item: LocalItem,
    nodeRef: unknown,
  ): Promise<void> {
    void nodeRef;
    const readable = node.vfs.createReadStream(virtualPath);
    const file = await fs.open(dest, 'w');
    try {
      for await (const chunk of readable as AsyncIterable<Buffer>) {
        await this.waitForUnpause(item);
        if (item.cancelled) {
          readable.destroy();
          await file.close().catch(() => undefined);
          await fs.rm(dest, { force: true }).catch(() => undefined);
          item.progress.state = 'failed';
          item.progress.error = 'cancelled';
          item.progress.updatedAt = Date.now();
          this.emitLocal(item.progress);
          return;
        }
        await file.write(chunk);
        const next = item.progress.bytesDone + chunk.length;
        if (Date.now() - item.lastTick > PROGRESS_TICK_MS) {
          item.lastTick = Date.now();
          this.tickLocal(item, Math.min(next, item.progress.bytesTotal || next));
        }
      }
      await file.close();
      item.progress.bytesDone = item.progress.bytesTotal || item.progress.bytesDone;
      this.finishLocal(item, item.progress.bytesDone);
      this.target.send('ev', { type: 'state' });
    } catch (err) {
      await file.close().catch(() => undefined);
      await fs.rm(dest, { force: true }).catch(() => undefined);
      item.progress.bytesDone = item.progress.bytesDone;
      throw err;
    }
  }

  private async waitForUnpause(item: LocalItem): Promise<void> {
    while (item.paused && !item.cancelled) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // --- local item registry ----------------------------------------------

  localList(): LocalTransfer[] {
    return [...this.localItems.values()].map((i) => i.progress).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Core chunk transfers plus the app's own imports/exports. */
  async allTransfers(): Promise<LocalTransfer[]> {
    const node = await this.node();
    const core = (node.transferList?.() ?? []).map((t): LocalTransfer => ({ ...t, basis: 'core' }));
    return [...core, ...this.localList()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  pauseLocal(id: string): void {
    const item = this.localItems.get(id);
    if (!item || item.progress.state !== 'active') return;
    item.paused = true;
    item.progress.state = 'paused';
    this.emitLocal(item.progress);
  }

  resumeLocal(id: string): void {
    const item = this.localItems.get(id);
    if (!item || item.progress.state !== 'paused') return;
    item.paused = false;
    item.progress.state = 'active';
    this.emitLocal(item.progress);
  }

  cancelLocal(id: string): void {
    const item = this.localItems.get(id);
    if (!item || item.progress.state === 'done') return;
    item.cancelled = true;
    item.paused = false;
    item.progress.state = 'failed';
    item.progress.error = 'cancelled';
    item.progress.updatedAt = Date.now();
    this.emitLocal(item.progress);
  }

  private beginLocalItem(
    kind: 'upload' | 'download',
    pathStr: string,
    nodeId: string | undefined,
    bytesTotal: number,
  ): LocalItem {
    const progress: LocalTransfer = {
      id: `l-${randomBytes(5).toString('hex')}`,
      kind,
      path: pathStr,
      nodeId,
      bytesDone: 0,
      bytesTotal,
      bytesResumed: 0,
      state: 'active',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      basis: 'local-import',
    };
    const item: LocalItem = { progress, paused: false, cancelled: false, lastTick: 0 };
    this.localItems.set(progress.id, item);
    this.emitLocal(progress);
    return item;
  }

  private emitLocal(progress: LocalTransfer): void {
    this.target.send('ev', { type: 'transfer', data: { ...progress } });
  }

  private tickLocal(item: LocalItem, bytesDone: number): void {
    item.progress.bytesDone = bytesDone;
    item.progress.updatedAt = Date.now();
    this.emitLocal(item.progress);
  }

  private finishLocal(item: LocalItem, bytesDone: number): void {
    item.progress.bytesDone = bytesDone;
    item.progress.state = 'done';
    item.progress.updatedAt = Date.now();
    this.emitLocal(item.progress);
    setTimeout(() => this.localItems.delete(item.progress.id), 15_000);
  }

  private failLocal(item: LocalItem, error: string): void {
    item.progress.state = 'failed';
    item.progress.error = error;
    item.progress.updatedAt = Date.now();
    this.emitLocal(item.progress);
    setTimeout(() => this.localItems.delete(item.progress.id), 60_000);
  }

  // --- settings ----------------------------------------------------------

  async getSettings(): Promise<{ ui: UiSettings; deviceName: string; vault: string }> {
    const node = await this.node();
    return {
      ui: node.profile.ui,
      deviceName: node.profile.deviceName,
      vault: this.vaultDescriptionValue,
    };
  }

  async updateUiSettings(patch: Partial<UiSettings>): Promise<{ ui: UiSettings }> {
    const node = await this.node();
    const profile = node.profile;
    const oldLetter = profile.ui.driveLetter;
    profile.ui = { ...profile.ui, ...patch };
    if (patch.notifications) {
      profile.ui.notifications = { ...profile.ui.notifications, ...patch.notifications };
    }
    await this.saveNodeProfile(node);
    if (patch.driveLetter !== undefined || patch.mountOnStart !== undefined) {
      try {
        if (oldLetter !== profile.ui.driveLetter && this.mountedDriveLetter) {
          await this.unmountExplorerDrive();
        }
        if (profile.ui.mountOnStart) await this.mountExplorerDrive();
        else await this.unmountExplorerDrive();
      } catch (err) {
        this.target.send('ev', { type: 'notice', data: { level: 'warn', message: `Drive setting saved, but the Explorer drive could not be updated: ${friendlyError(err)}` } });
      }
    }
    if (patch.launchAtLogin !== undefined) {
      // A real OS effect, and deliberately the only one that touches Windows
      // configuration here; the rest lives in the profile file.
      app.setLoginItemSettings({
        openAtLogin: patch.launchAtLogin,
        args: process.defaultApp ? ['.'] : ['--hidden'],
      });
    }
    if (patch.maxParallelTransfers !== undefined) {
      node.transfers?.setParallelism(Math.max(1, Math.min(16, patch.maxParallelTransfers)));
    }
    this.target.send('ev', { type: 'state' });
    return { ui: profile.ui };
  }

  async renameSelf(displayName: string): Promise<void> {
    const node = await this.node();
    await node.renameSelf(displayName.trim());
  }

  async updateConnectionSettings(patch: {
    lanDiscovery?: boolean;
    discoveryPort?: number;
    rendezvous?: string;
  }): Promise<void> {
    const node = await this.node();
    const group = node.groupConfig;
    if (!group) throw new Error('This PC is not in a group yet.');
    if (patch.lanDiscovery !== undefined) group.lanDiscovery = patch.lanDiscovery;
    if (patch.discoveryPort !== undefined) {
      group.discoveryPort = Math.min(65535, Math.max(1, Math.round(patch.discoveryPort)));
    }
    if (patch.rendezvous !== undefined) {
      const value = patch.rendezvous.trim();
      if (value && !isValidRendezvousAddress(value)) {
        throw new Error('Use a TCP host:port or a secure relay URL such as wss://example.onrender.com/relay.');
      }
      group.rendezvous = value.length > 0 ? value : undefined;
    }
    await this.saveNodeProfile(node);
    // Discovery and rendezvous clients are constructed inside openGroup(), so
    // these changes apply on the next launch. Say so rather than letting the
    // toggle look like it took effect instantly.
    this.target.send('ev', {
      type: 'notice',
      data: {
        level: 'info',
        message: 'Connection settings saved. Restart Helix for them to take effect.',
      },
    });
    this.target.send('ev', { type: 'state' });
  }

  // --- storage / membership ---------------------------------------------

  async setContribution(bytes: number, paused?: boolean): Promise<void> {
    const node = await this.node();
    await node.setContribution(Math.max(0, Math.round(bytes)), { paused });
  }

  /**
   * Drive letters backed by a fixed local disk (Win32 DriveType 3).
   *
   * fs.statfs cannot tell a fixed disk from a mapped network drive: the WebDAV
   * redirector answers size queries with the local volume's numbers, which is
   * why the mounted Helix drive once appeared in the storage picker and the
   * chunk store created its folders inside the group drive.
   */
  private async fixedLocalRoots(): Promise<Set<string> | null> {
    if (process.platform !== 'win32') return null;
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3').DeviceID"],
        { windowsHide: true, timeout: 20_000 },
      );
      const roots = new Set(
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim().toUpperCase())
          .filter((line) => /^[A-Z]:$/.test(line))
          .map((line) => `${line}\\`),
      );
      return roots.size > 0 ? roots : null;
    } catch {
      // WMI unavailable: callers fall back to rejecting at least the mounted
      // Helix letter rather than blocking storage selection entirely.
      return null;
    }
  }

  private mountedRoot(): string | null {
    return this.mountedDriveLetter ? `${this.mountedDriveLetter.replace(/:?$/, '')}:\\`.toUpperCase() : null;
  }

  private async assertLocalStorageRoot(storageRoot: string): Promise<void> {
    const volumeRoot = path.win32.parse(storageRoot).root.toUpperCase();
    if (!/^[A-Z]:\\$/.test(volumeRoot)) {
      throw new Error('Choose a local disk such as D:\\ for Helix storage.');
    }
    if (volumeRoot === this.mountedRoot()) {
      throw new Error(`Helix cannot store its data on its own drive (${volumeRoot.slice(0, 2)}). Choose a local disk such as D:.`);
    }
    const fixed = await this.fixedLocalRoots();
    if (fixed && !fixed.has(volumeRoot)) {
      throw new Error(`${volumeRoot} is not a fixed local disk. Helix keeps encrypted pieces on a local disk, never on a mapped network drive.`);
    }
  }

  async listStorageVolumes(): Promise<StorageVolume[]> {
    if (process.platform !== 'win32') return [];
    const fixed = await this.fixedLocalRoots();
    const mounted = this.mountedRoot();
    const volumes: StorageVolume[] = [];
    for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
      const root = `${String.fromCharCode(code)}:\\`;
      if (root === mounted) continue;
      if (fixed && !fixed.has(root)) continue;
      try {
        const stat = await fs.statfs(root);
        const block = Number(stat.bsize);
        const totalBytes = block * Number(stat.blocks);
        const freeBytes = block * Number(stat.bavail);
        if (totalBytes > 0) volumes.push({ root, totalBytes, freeBytes });
      } catch {
        // Unmounted and inaccessible drive letters are not selectable.
      }
    }
    return volumes;
  }

  async setStorageVolume(root: string): Promise<void> {
    if (process.platform !== 'win32') throw new Error('Storage volume selection is only available on Windows.');
    const normalized = root.trim().toUpperCase();
    if (!/^[C-Z]:\\$/.test(normalized)) throw new Error('Choose a mounted Windows volume such as D:\\.');
    await this.assertLocalStorageRoot(normalized);
    const volume = (await this.listStorageVolumes()).find((item) => item.root.toUpperCase() === normalized);
    if (!volume) throw new Error(`${normalized} is not currently available.`);

    const node = await this.node();
    const group = node.groupConfig;
    if (!group) throw new Error('Create or join a group first.');
    const currentRoot = path.win32.parse(group.storageRoot).root.toUpperCase();
    if (currentRoot === normalized) return;

    const nextRoot = path.win32.join(normalized, 'Helix Storage', group.groupId);
    try {
      const existing = await fs.readdir(nextRoot);
      if (existing.length) throw new Error('The automatically managed Helix storage folder already contains files. Choose another volume.');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await node.setStorageRoot(nextRoot);
    this.target.send('ev', { type: 'state' });
  }

  private async ensureStorageCapacity(storageRoot: string, contributionBytes: number): Promise<void> {
    if (contributionBytes <= 0) return;
    const needed = Math.max(0, Math.round(contributionBytes)) + 64 * 1024 ** 2;
    if (!needed) return;
    try {
      const stat = await fs.statfs(storageRoot);
      const free = Number(stat.bavail) * Number(stat.bsize);
      if (free < needed) {
        throw new Error(`The selected volume has ${Math.floor(free / 1024 ** 3)} GB free; it needs space for the contribution plus a 64 MB safety margin. Choose another drive or lower the contribution.`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('The selected volume has ')) throw err;
      throw new Error(`Helix cannot check free space on the selected volume: ${friendlyError(err)}`);
    }
  }

  async driveStatus(): Promise<{ mounted: boolean; letter: string; service: string; engine: 'driver' | 'webdav' }> {
    const node = await this.node();
    const letter = node.profile.ui.driveLetter;
    if (this.driveEngine === 'driver') {
      const mounted = Boolean(this.driver?.isAlive() && this.driver.mountedLetter === letter);
      return {
        mounted,
        letter,
        engine: 'driver',
        service: mounted
          ? "The Helix drive runs on the bundled filesystem driver, so Explorer shows the group's own used and free space instead of this PC's disk."
          : 'The Helix drive will use the bundled filesystem driver when it is mounted.',
      };
    }
    const service = await webClientStatus();
    const mapped = await currentMapping(letter);
    const mounted = Boolean(
      this.webdavServer?.running &&
      mapped &&
      this.mountedDriveLetter === letter &&
      mapped.toLowerCase() === davUncPath(this.webdavServer.url).toLowerCase(),
    );
    return { mounted, letter, engine: 'webdav', service: this.driveNote ?? service.detail };
  }

  async mountExplorerDrive(): Promise<{ letter: string }> {
    const node = await this.node();
    if (!node.profile.group) throw new Error('Create or join a group before mounting its drive.');
    // Mounting is idempotent: Settings can save while the drive is already up,
    // and remounting a live driver would collide with its own letter.
    if (this.driver?.isAlive() && this.mountedDriveLetter === node.profile.ui.driveLetter) {
      return { letter: this.mountedDriveLetter };
    }
    // Every Helix mapping points at a loopback port that only exists while this
    // process runs, so any 127.0.0.1 WebDAV mapping seen here is dead unless it
    // is the one we are about to create. Clearing them keeps Explorer from
    // accumulating red "disconnected" network locations from earlier runs.
    await disconnectStaleHelixMappings().catch(() => undefined);
    if (!this.driver?.isAlive()) await cleanupStaleDriverMounts().catch(() => undefined);
    // Never let a preferred letter replace a local disk or another network
    // drive. If it is occupied, choose only from Windows' verified free set.
    const letter = selectFreeDriveLetter(node.profile.ui.driveLetter, await availableLetters());
    if (letter !== node.profile.ui.driveLetter.toUpperCase()) {
      node.profile.ui.driveLetter = letter;
      const store = this.profileStores.get(node) ?? this.profileStore;
      await store?.save(node.profile);
      this.target.send('ev', { type: 'state' });
    }
    if (!this.webdavServer) {
      this.webdavServer = new WebdavServer({
        vfs: node.vfs,
        mountName: node.profile.group.groupName,
        quota: () => ({
          usedBytes: logicalDriveBytes(node.vfs),
          availableBytes: node.capacity().usable,
        }),
        rootMode: false,
        onError: (err, context) => this.target.send('ev', { type: 'notice', data: { level: 'error', message: `Explorer drive ${context}: ${err.message}` } }),
      });
    }
    const url = await this.webdavServer.start();
    const label = driveLabel(node.profile.group.groupName, driveCapacityBytes(node));
    const iconPath = driveIconPath();

    // Prefer the bundled filesystem driver: Explorer then shows the group's own
    // used and free space, not the size of the disk holding the WebDAV cache.
    const availability = driverAvailability();
    if (availability.available) {
      try {
        if (!this.driver?.isAlive()) {
          this.driver = new DriverMount({
            cacheDir: path.join(app.getPath('userData'), 'helix', 'vfs'),
            logFile: path.join(this.dataDir, 'rclone.log'),
            cacheLimitBytes: node.profile.group.cacheBytes,
            log: (line) => console.log(`[helix] ${line}`),
          });
        }
        const mounted = await this.driver.mount({ letter, url, label, iconPath });
        this.driveEngine = 'driver';
        this.driveNote = null;
        this.mountedDriveLetter = mounted;
        this.target.send('ev', { type: 'state' });
        return { letter: mounted };
      } catch (err) {
        this.driveNote = `${friendlyError(err)} Helix is using the Windows WebDAV mapping instead; Explorer will show this PC's disk numbers for the drive.`;
        this.target.send('ev', { type: 'notice', data: { level: 'warn', message: this.driveNote } });
      }
    } else {
      this.driveNote = availability.detail;
    }

    try {
      // Replace a stale Helix mapping left behind by a crash or a previous
      // port; otherwise every later mount fails with "already mapped".
      const result = await mountDrive({ letter, url, replace: true, label, iconPath });
      this.driveEngine = 'webdav';
      this.mountedDriveLetter = result.letter;
      this.target.send('ev', { type: 'state' });
      return { letter: result.letter };
    } catch (err) {
      await this.webdavServer.stop();
      this.webdavServer = null;
      throw err;
    }
  }

  async unmountExplorerDrive(): Promise<void> {
    // Only disconnect a letter Helix itself successfully mounted. A profile's
    // preferred letter may belong to another network drive when Helix is idle.
    if (this.driveEngine === 'driver') {
      await this.driver?.unmount().catch(() => undefined);
    } else if (this.mountedDriveLetter) {
      // A driver mount that fell back to WebDAV reports the webdav engine, so
      // the letter here is always the one `net use` created.
      await unmountDrive(this.mountedDriveLetter);
    }
    this.mountedDriveLetter = null;
    await this.webdavServer?.stop();
    this.webdavServer = null;
    this.target.send('ev', { type: 'state' });
  }

  async openExplorerDrive(): Promise<void> {
    const node = await this.node();
    if (!this.mountedDriveLetter) await this.mountExplorerDrive();
    await openInExplorer(`${node.profile.ui.driveLetter}\\`);
  }

  async setCacheLimit(bytes: number): Promise<void> {
    const node = await this.node();
    await node.setCacheLimit(Math.max(0, Math.round(bytes)));
  }

  async withdrawStorage(): Promise<{ moved: number; stillHere: number }> {
    const node = await this.node();
    return node.beginWithdrawal();
  }

  async drainAgain(): Promise<{ moved: number; stillHere: number } | null> {
    const node = await this.node();
    if (!node.profile.group) return null;
    return node.drainLocalData();
  }

  async createInvite(role: 'admin' | 'editor' | 'viewer', ttlHours: number): Promise<string> {
    const node = await this.node();
    return node.createInviteCode(role, Math.max(1, Math.min(720, Math.round(ttlHours))));
  }

  async setRole(deviceId: string, role: 'admin' | 'editor' | 'viewer'): Promise<void> {
    const node = await this.node();
    await node.setMemberRole(deviceId as never, role);
  }

  async removeMember(deviceId: string, reason?: string): Promise<void> {
    const node = await this.node();
    await node.removeMember(deviceId as never, reason?.trim() || undefined);
  }

  async removalImpact(deviceId: string): Promise<{ chunks: number; bytes: number; files: string[] }> {
    const node = await this.node();
    return node.removalImpact(deviceId as never);
  }

  async approveJoin(deviceId: string): Promise<void> {
    const node = await this.node();
    await node.approveJoin(deviceId as never);
  }

  async declineJoin(deviceId: string): Promise<void> {
    const node = await this.node();
    await node.declineJoin(deviceId as never);
  }

  async updateGroupSettings(settings: Partial<GroupSettings>): Promise<void> {
    const node = await this.node();
    await node.updateSettings(settings);
  }

  async openStorageFolder(): Promise<void> {
    const node = await this.node();
    const group = node.groupConfig;
    if (!group) throw new Error('This PC is not in a group yet.');
    await shell.openPath(group.storageRoot).catch(() => undefined);
  }

  // --- tray / notifications ---------------------------------------------

  showNotification(title: string, body: string): void {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title,
      body,
      icon: this.appIcon(),
    });
    n.on('click', () => this.target.focusMainWindow());
    n.show();
  }

  appIcon(): Electron.NativeImage {
    if (!this.cachedIcon) {
      // avoids importing icons.ts's PNG encoder twice in the hot path
      this.cachedIcon = nativeImage.createFromBuffer(windowIconPng(128), { scaleFactor: 1 });
    }
    return this.cachedIcon;
  }

  /**
   * Whether the desktop keeps the node running when the window is closed.
   * Determined live so a settings change applies to the next close.
   */
  closeHidesToTray(): boolean {
    try {
      return this.helixNode?.profile.ui.minimiseToTray ?? true;
    } catch {
      return true;
    }
  }

  /** Orderly shutdown: pause the node, drop fuzz, then stop. */
  async shutdown(): Promise<void> {
    await this.cleanupTemp();
    await this.unmountExplorerDrive().catch(() => undefined);
    try {
      await this.helixNode?.stop();
    } catch {
      // Camera: stopping must not block exit.
    }
  }

  /** Wipe streamed-out temp files; safe to call on quit only. */
  async cleanupTemp(): Promise<void> {
    await fs.rm(this.tempDir, { force: true, recursive: true }).catch(() => undefined);
  }
}

function isValidRendezvousAddress(value: string): boolean {
  if (/^[\w.\-]+(:\d{2,5})?$/.test(value)) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && !!url.hostname && url.pathname === '/relay' &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}
