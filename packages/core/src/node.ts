import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import {
  Capability,
  ChunkHash,
  DeviceId,
  GroupSettings,
  InviteToken,
  PeerPresence,
  Role,
  TransferProgress,
} from './types';
import { DeviceIdentity, generateDeviceIdentity, signObject } from './crypto/identity';
import { generateContentKey } from './crypto/content';
import { createInvite, decodeInvite, encodeInvite, inviteExpired } from './crypto/invite';
import { OperationLog, SYNC_BUDGET_BYTES, serializedSize } from './oplog/log';
import { Operation, OpPayload, describeOp } from './oplog/ops';
import {
  GroupState,
  adminRecoveryClaim,
  capacityReport,
  emptyState,
  materialize,
  memberCan,
  pathOf,
  trashedTopLevel,
  versionHistory,
} from './oplog/state';
import { ChunkStore, QuotaExceededError } from './storage/chunkstore';
import {
  atRiskIfRemoved,
  drainOrder,
  planFor,
  referencedChunks,
  replicationHealth,
} from './storage/placement';
import { TransferManager, appendAt } from './transfers/manager';
import { PeerListener, dialPeer, adoptSocket } from './net/transport';
import { LanDiscovery, DiscoveredPeer, localAddresses } from './net/discovery';
import { RendezvousClient } from './net/rendezvous';
import { PeerSession } from './net/peer';
import { Envelope, WireMessage } from './net/protocol';
import { DriveBackend, Vfs } from './vfs/vfs';
import { LocalGroupConfig, LocalProfile, ProfileStore, SecretVault } from './config';

export interface HelixNodeOptions {
  dataDir: string;
  profileStore: ProfileStore;
  vault: SecretVault;
  appVersion: string;
  deviceName: string;
  /** Reserve the unused contribution on the member's selected volume. */
  reserveContribution?: boolean;
}

export interface JoinRequestRecord {
  deviceId: DeviceId;
  displayName: string;
  signingPublicKey: string;
  inviteId: string;
  role: Role;
  requestedAt: number;
}

export type NodeEvent =
  | 'state'
  | 'peers'
  | 'transfer'
  | 'notice'
  | 'alert'
  | 'joinRequest'
  | 'conflict'
  | 'ready';

/**
 * One running member of a group.
 *
 * Owns the operation log, the local chunk store, the peer connections, and the
 * virtual file system the WebDAV server exposes. Everything the UI needs goes
 * through this class so there is exactly one place where permissions, storage
 * limits and availability are decided.
 */
export class HelixNode extends EventEmitter implements DriveBackend {
  identity!: DeviceIdentity;
  profile!: LocalProfile;
  readonly vfs: Vfs;
  store!: ChunkStore;
  transfers!: TransferManager;

  private log?: OperationLog;
  private current: GroupState = emptyState('');
  private groupContentKey?: string;
  private listener?: PeerListener;
  private discovery?: LanDiscovery;
  private rendezvous?: RendezvousClient;
  private peers = new Map<DeviceId, PeerSession>();
  private dialing = new Set<string>();
  private joinRequests = new Map<DeviceId, JoinRequestRecord>();
  private pendingInvites = new Map<string, InviteToken>();
  private rebuildTimer?: NodeJS.Timeout;
  private replicationQueue = new Set<ChunkHash>();
  private replicating = false;
  private maintenanceTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private lastSeen = new Map<DeviceId, number>();
  private offlineNotified = new Set<DeviceId>();
  private started = false;

  constructor(private readonly opts: HelixNodeOptions) {
    super();
    this.vfs = new Vfs(this);
  }

  // --- lifecycle --------------------------------------------------------

  async start(): Promise<void> {
    this.profile = await this.opts.profileStore.load(this.opts.deviceName);
    const secrets = await this.opts.vault.load();

    if (secrets.identity) {
      this.identity = JSON.parse(secrets.identity) as DeviceIdentity;
    } else {
      this.identity = generateDeviceIdentity();
      await this.saveSecrets({ identity: JSON.stringify(this.identity) });
    }
    if (secrets.contentKey) this.groupContentKey = secrets.contentKey;

    if (this.profile.group) await this.openGroup(this.profile.group);
    this.started = true;
    this.emit('ready');
  }

  async stop(): Promise<void> {
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    if (this.reconnectTimer) clearInterval(this.reconnectTimer);
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.discovery?.stop();
    this.rendezvous?.stop();
    this.listener?.stop();
    for (const peer of this.peers.values()) peer.close('app is shutting down');
    this.peers.clear();
  }

  get isConfigured(): boolean {
    return !!this.profile?.group && !!this.log;
  }

  get groupConfig(): LocalGroupConfig | undefined {
    return this.profile?.group;
  }

  get peerPort(): number {
    return this.listener?.port ?? 0;
  }

  // --- group creation and joining ---------------------------------------

  async createGroup(params: {
    groupId?: string;
    groupName: string;
    displayName: string;
    storageRoot: string;
    contributionBytes: number;
    rendezvous?: string;
    discoveryPort?: number;
    lanDiscovery?: boolean;
  }): Promise<void> {
    if (this.profile.group) throw new Error('This PC is already part of a group.');
    const groupId = params.groupId ?? randomBytes(16).toString('hex');
    this.groupContentKey = generateContentKey();
    await this.saveSecrets({ contentKey: this.groupContentKey });

    this.profile.deviceName = params.displayName;
    this.profile.group = {
      groupId,
      groupName: params.groupName,
      storageRoot: groupStoragePath(params.storageRoot, groupId),
      contributionBytes: params.contributionBytes,
      cacheBytes: 2 * 1024 * 1024 * 1024,
      contributionPaused: false,
      tcpPort: 0,
      discoveryPort: params.discoveryPort ?? 47631,
      lanDiscovery: params.lanDiscovery ?? true,
      rendezvous: params.rendezvous,
      knownPeers: [],
      joinPending: false,
    };
    await this.opts.profileStore.save(this.profile);
    await this.openGroup(this.profile.group);

    await this.log!.append({
      t: 'group.create',
      name: params.groupName,
      founder: this.identity.deviceId,
      founderKey: this.identity.publicKey,
      founderName: params.displayName,
    });
    await this.publishStorageState();
    this.rebuild();
  }

  /**
   * Join using an invite. This contacts a bootstrap member, which records a
   * pending request. An admin must approve before any file becomes readable.
   */
  async joinWithInvite(params: {
    invite: string;
    displayName: string;
    storageRoot: string;
    contributionBytes: number;
    discoveryPort?: number;
  }): Promise<{ status: 'pending' | 'joined'; message: string }> {
    if (this.profile.group) throw new Error('This PC is already part of a group.');
    const token = decodeInvite(params.invite);
    if (inviteExpired(token)) {
      throw new Error('That invite has expired. Ask the group for a new one.');
    }

    this.groupContentKey = token.contentKey;
    await this.saveSecrets({ contentKey: token.contentKey });

    this.profile.deviceName = params.displayName;
    this.profile.group = {
      groupId: token.groupId,
      groupName: token.groupName,
      storageRoot: groupStoragePath(params.storageRoot, token.groupId),
      contributionBytes: params.contributionBytes,
      cacheBytes: 2 * 1024 * 1024 * 1024,
      contributionPaused: false,
      tcpPort: 0,
      discoveryPort: params.discoveryPort ?? 47631,
      lanDiscovery: true,
      rendezvous: token.rendezvous,
      knownPeers: token.bootstrap,
      joinPending: true,
    };
    await this.opts.profileStore.save(this.profile);
    await this.openGroup(this.profile.group);

    const errors: string[] = [];
    for (const address of token.bootstrap) {
      try {
        const peer = await this.dial(address, { allowNonMember: true });
        if (!peer) continue;
        const reply = await peer.request({
          m: 'join.request',
          invite: params.invite,
          displayName: params.displayName,
          signingPublicKey: this.identity.publicKey,
        });
        const body = reply.body as { m: string; message?: string; reason?: string };
        if (body.m === 'join.accepted') {
          this.profile.group.joinPending = false;
          await this.opts.profileStore.save(this.profile);
          await this.publishStorageState();
          return { status: 'joined', message: 'You are in. Files will start appearing shortly.' };
        }
        if (body.m === 'join.pending') {
          return {
            status: 'pending',
            message:
              body.message ??
              'Your request was sent. An admin needs to approve it before the drive appears.',
          };
        }
        if (body.m === 'join.rejected') errors.push(body.reason ?? 'the group declined the request');
      } catch (err) {
        errors.push(`${address}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (token.rendezvous && this.rendezvous) {
      try {
        await this.rendezvous.waitConnected();
        const socket = await this.rendezvous.openRelay(token.inviter);
        const peer = await adoptSocket(socket, this.handshakeOptions(), 'initiator', 'relay', token.rendezvous);
        this.adoptPeer(peer);
        const reply = await peer.request({
          m: 'join.request',
          invite: params.invite,
          displayName: params.displayName,
          signingPublicKey: this.identity.publicKey,
        });
        const body = reply.body as { m: string; message?: string; reason?: string };
        if (body.m === 'join.accepted') {
          this.profile.group.joinPending = false;
          await this.opts.profileStore.save(this.profile);
          await this.publishStorageState();
          return { status: 'joined', message: 'You are in. Files will start appearing shortly.' };
        }
        if (body.m === 'join.pending') {
          return { status: 'pending', message: body.message ?? 'Your request was sent. An admin needs to approve it before the drive appears.' };
        }
        if (body.m === 'join.rejected') errors.push(body.reason ?? 'the group declined the request');
      } catch (err) {
        errors.push(`relay: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    throw new Error(
      errors.length
        ? `Could not reach anyone in the group. ${errors.join('; ')}`
        : 'The invite contains no addresses to connect to.',
    );
  }

  async createInviteCode(role: Role = 'editor', ttlHours = 72): Promise<string> {
    this.requireCapability('manage_members');
    const group = this.requireGroup();
    const token = createInvite({
      groupId: group.groupId,
      groupName: group.groupName,
      contentKey: this.contentKey(),
      inviter: this.identity.deviceId,
      inviterName: this.profile.deviceName,
      inviterKey: this.identity.publicKey,
      inviterPrivateKey: this.identity.privateKey,
      bootstrap: this.reachableAddresses(),
      rendezvous: group.rendezvous,
      role,
      ttlMs: ttlHours * 60 * 60 * 1000,
    });
    this.pendingInvites.set(token.inviteId, token);
    return encodeInvite(token);
  }

  pendingJoinRequests(): JoinRequestRecord[] {
    return [...this.joinRequests.values()];
  }

  async approveJoin(deviceId: DeviceId, role?: Role): Promise<void> {
    this.requireCapability('manage_members');
    const request = this.joinRequests.get(deviceId);
    if (!request) throw new Error('That request is no longer pending.');
    await this.log!.append({
      t: 'member.add',
      deviceId: request.deviceId,
      signingPublicKey: request.signingPublicKey,
      displayName: request.displayName,
      role: role ?? request.role,
      inviteId: request.inviteId,
    });
    this.joinRequests.delete(deviceId);
    this.pendingInvites.delete(request.inviteId);
    const peer = this.peers.get(deviceId);
    peer?.notify({ m: 'join.accepted', role: role ?? request.role, groupId: this.current.groupId });
    this.rebuild();
    void this.syncWithPeer(peer);
  }

  async declineJoin(deviceId: DeviceId, reason = 'An admin declined the request.'): Promise<void> {
    this.requireCapability('manage_members');
    this.joinRequests.delete(deviceId);
    const peer = this.peers.get(deviceId);
    peer?.notify({ m: 'join.rejected', reason });
    peer?.close('join declined');
    this.emit('state');
  }

  // --- membership -------------------------------------------------------

  async setMemberRole(deviceId: DeviceId, role: Role): Promise<void> {
    this.requireCapability('manage_members');
    await this.log!.append({ t: 'member.role', deviceId, role });
    this.rebuild();
  }

  async removeMember(deviceId: DeviceId, reason?: string): Promise<void> {
    this.requireCapability('manage_members');
    await this.log!.append({ t: 'member.remove', deviceId, reason });
    this.peers.get(deviceId)?.close('removed from the group');
    this.peers.delete(deviceId);
    this.rebuild();
  }

  async renameSelf(displayName: string): Promise<void> {
    this.profile.deviceName = displayName;
    await this.opts.profileStore.save(this.profile);
    if (this.log && this.current.members.has(this.identity.deviceId)) {
      await this.log.append({ t: 'member.rename', deviceId: this.identity.deviceId, displayName });
      this.rebuild();
    }
  }

  /** What happens to the group's data if this member is removed. */
  removalImpact(deviceId: DeviceId): { chunks: number; bytes: number; files: string[] } {
    const risk = atRiskIfRemoved(this.current, deviceId);
    const atRisk = new Set(risk.chunks);
    const files: string[] = [];
    for (const node of this.current.nodes.values()) {
      if (node.kind !== 'file' || !node.currentVersionId) continue;
      const version = this.current.versions.get(node.currentVersionId);
      if (!version) continue;
      if (version.chunks.some((hash) => atRisk.has(hash))) files.push(pathOf(this.current, node.id));
      if (files.length >= 50) break;
    }
    return { chunks: risk.chunks.length, bytes: risk.bytes, files };
  }

  /** Sign an endorsement so a majority of members can restore admin access. */
  endorseAdminRecovery(deviceId: DeviceId): { deviceId: DeviceId; sig: string } {
    const claim = JSON.parse(adminRecoveryClaim(this.current.groupId, deviceId));
    return {
      deviceId: this.identity.deviceId,
      sig: signObject(this.identity.privateKey, claim),
    };
  }

  async submitAdminRecovery(
    deviceId: DeviceId,
    endorsements: Array<{ deviceId: DeviceId; sig: string }>,
  ): Promise<void> {
    await this.log!.append({ t: 'member.recoverAdmin', deviceId, endorsements });
    this.rebuild();
  }

  // --- storage contribution ---------------------------------------------

  async setContribution(bytes: number, opts: { paused?: boolean } = {}): Promise<void> {
    const group = this.requireGroup();
    const usage = await this.store.usage();
    const nextBytes = Math.max(0, Math.round(bytes));
    if (nextBytes < usage.pinnedBytes) {
      // Lowering below what is already stored means data has to move first.
      this.emit('notice', {
        level: 'warn',
        message:
          `This PC currently stores ${usage.pinnedBytes} bytes for the group. ` +
          `Lowering the limit to ${nextBytes} will drain the difference to other members ` +
          `as they come online; nothing is deleted until a copy exists elsewhere.`,
      });
    }
    const previousBytes = group.contributionBytes;
    const previousPaused = group.contributionPaused;
    await this.store.setContribution(nextBytes);
    group.contributionBytes = nextBytes;
    if (opts.paused !== undefined) group.contributionPaused = opts.paused;
    try {
      await this.opts.profileStore.save(this.profile);
    } catch (err) {
      group.contributionBytes = previousBytes;
      group.contributionPaused = previousPaused;
      await this.store.setContribution(previousBytes).catch(() => undefined);
      throw err;
    }
    await this.publishStorageState(opts.paused === false ? false : undefined);
    this.rebuild();
  }

  async setCacheLimit(bytes: number): Promise<void> {
    const group = this.requireGroup();
    group.cacheBytes = Math.max(0, bytes);
    this.store.setCacheLimit(group.cacheBytes);
    await this.opts.profileStore.save(this.profile);
  }

  /** Move empty local storage to a new Helix-owned volume folder. */
  async setStorageRoot(storageRoot: string): Promise<void> {
    const group = this.requireGroup();
    const nextRoot = path.resolve(storageRoot);
    if (samePath(nextRoot, group.storageRoot)) return;
    const usage = await this.store.usage();
    if (usage.pinnedBytes || usage.cacheBytes || usage.stagingBytes || this.transfers.list().length) {
      throw new Error('Move the storage volume before storing files or while all transfers are stopped. Existing data is not moved automatically.');
    }

    await fs.mkdir(nextRoot, { recursive: true });
    const nextStore = new ChunkStore({
      root: nextRoot,
      contributionBytes: group.contributionBytes,
      cacheBytes: group.cacheBytes,
      reserveContribution: this.opts.reserveContribution,
    });
    nextStore.useContentKey(() => this.contentKey());
    await nextStore.open();
    const nextUsage = await nextStore.usage();
    if (nextUsage.pinnedBytes || nextUsage.cacheBytes || nextUsage.stagingBytes) {
      await nextStore.releaseReservation().catch(() => undefined);
      throw new Error('The selected Helix storage folder already contains data. Choose another volume or folder.');
    }

    const previousRoot = group.storageRoot;
    group.storageRoot = nextRoot;
    try {
      await this.opts.profileStore.save(this.profile);
    } catch (err) {
      group.storageRoot = previousRoot;
      await nextStore.releaseReservation().catch(() => undefined);
      throw err;
    }

    const previousStore = this.store;
    this.store = nextStore;
    this.transfers = this.createTransferManager(nextStore);
    await previousStore.releaseReservation().catch((err) => {
      this.emit('notice', { level: 'warn', message: `The new storage volume is active, but Helix could not release the old volume reservation: ${String(err)}` });
    });
    this.emit('state');
  }

  /**
   * Begin withdrawing storage. Data is moved to other members before it is
   * deleted here, and the member is told what is still at risk.
   */
  async beginWithdrawal(): Promise<{ moved: number; stillHere: number }> {
    const group = this.requireGroup();
    group.contributionPaused = true;
    await this.opts.profileStore.save(this.profile);
    await this.log!.append({
      t: 'member.storage',
      deviceId: this.identity.deviceId,
      contributionBytes: group.contributionBytes,
      storedBytes: (await this.store.usage()).pinnedBytes,
      paused: true,
      withdrawing: true,
    });
    this.rebuild();
    return this.drainLocalData();
  }

  async drainLocalData(): Promise<{ moved: number; stillHere: number }> {
    const order = drainOrder(this.current, this.identity.deviceId, this.store.pinnedHashes());
    let moved = 0;
    for (const { hash, copiesElsewhere } of order) {
      if (copiesElsewhere >= Math.max(1, this.current.settings.replicationFactor)) {
        await this.store.drop(hash);
        await this.log!.append({ t: 'chunk.dropped', hashes: [hash] });
        moved += 1;
        continue;
      }
      const plaintext = await this.store.read(hash);
      if (!plaintext) continue;
      const plan = planFor(this.current, hash, plaintext.length, this.onlineIds());
      let placed = false;
      for (const target of plan.targets) {
        const peer = this.peers.get(target);
        if (!peer?.isOpen) continue;
        try {
          if (await this.transfers.pushChunk(hash, plaintext, peer)) {
            placed = true;
            break;
          }
        } catch {
          continue;
        }
      }
      if (placed) {
        await this.store.drop(hash);
        await this.log!.append({ t: 'chunk.dropped', hashes: [hash] });
        moved += 1;
      }
    }
    await this.publishStorageState();
    return { moved, stillHere: this.store.pinnedHashes().length };
  }

  async leaveGroup(options: { deleteLocalData: boolean }): Promise<void> {
    const group = this.requireGroup();
    await this.beginWithdrawal().catch(() => undefined);
    if (options.deleteLocalData) await this.store.purgeAll();
    this.discovery?.stop();
    this.rendezvous?.stop();
    this.listener?.stop();
    for (const peer of this.peers.values()) peer.close('left the group');
    this.peers.clear();
    this.log = undefined;
    this.current = emptyState('');
    delete this.profile.group;
    await this.opts.profileStore.save(this.profile);
    await this.saveSecrets({ contentKey: '' });
    void group;
    this.emit('state');
  }

  // --- group settings ---------------------------------------------------

  async updateSettings(settings: Partial<GroupSettings>): Promise<void> {
    this.requireCapability('manage_settings');
    await this.log!.append({ t: 'group.settings', settings });
    this.rebuild();
    this.scheduleReplication(this.underReplicatedLocalChunks());
  }

  // --- views for the UI -------------------------------------------------

  state(): GroupState {
    return this.current;
  }

  selfId(): DeviceId {
    return this.identity.deviceId;
  }

  contentKey(): string {
    if (!this.groupContentKey) throw new Error('No group content key is loaded on this PC.');
    return this.groupContentKey;
  }

  can(capability: Capability): boolean {
    if (!this.log) return false;
    // The founder of a brand new group is an admin before any member op exists.
    if (this.current.members.size === 0) return true;
    return memberCan(this.current, this.identity.deviceId, capability);
  }

  myRole(): Role | 'pending' | 'none' {
    const member = this.current.members.get(this.identity.deviceId);
    if (member && !member.removedAt) return member.role;
    if (this.profile?.group?.joinPending) return 'pending';
    return 'none';
  }

  onlineIds(): Set<DeviceId> {
    const out = new Set<DeviceId>([this.identity.deviceId]);
    for (const [deviceId, peer] of this.peers) if (peer.isOpen) out.add(deviceId);
    return out;
  }

  presence(): PeerPresence[] {
    const out: PeerPresence[] = [];
    for (const member of this.current.members.values()) {
      if (member.removedAt) continue;
      if (member.deviceId === this.identity.deviceId) {
        out.push({ deviceId: member.deviceId, online: true, via: 'lan', rttMs: 0 });
        continue;
      }
      const peer = this.peers.get(member.deviceId);
      out.push({
        deviceId: member.deviceId,
        online: !!peer?.isOpen,
        address: peer?.address,
        via: peer?.via,
        rttMs: peer?.rttMs,
        lastSeenAt: peer?.lastSeenAt ?? this.lastSeen.get(member.deviceId),
      });
    }
    return out;
  }

  capacity() {
    return capacityReport(this.current, this.onlineIds());
  }

  health() {
    return replicationHealth(this.current, this.onlineIds());
  }

  trash() {
    return trashedTopLevel(this.current).map((node) => this.vfs.describe(node));
  }

  history(nodeId: string) {
    return versionHistory(this.current, nodeId);
  }

  conflicts() {
    const out: Array<{ nodeId: string; path: string; versions: ReturnType<typeof versionHistory> }> = [];
    for (const node of this.current.nodes.values()) {
      if (!node.conflictVersionIds?.length || node.deletedAt) continue;
      out.push({
        nodeId: node.id,
        path: pathOf(this.current, node.id),
        versions: [node.currentVersionId!, ...node.conflictVersionIds]
          .map((id) => this.current.versions.get(id)!)
          .filter(Boolean),
      });
    }
    return out;
  }

  activity(limit = 60) {
    const nameOf = (id: DeviceId) => this.current.members.get(id)?.displayName ?? 'someone';
    return (this.log?.all() ?? [])
      .slice(-limit)
      .reverse()
      .map((op) => ({
        id: op.id,
        at: op.hlc.wall,
        author: op.author,
        authorName: nameOf(op.author),
        text: describeOp(op, nameOf),
      }));
  }

  transferList(): TransferProgress[] {
    return this.transfers?.list() ?? [];
  }

  async storageUsage() {
    return this.store.usage();
  }

  // --- DriveBackend -----------------------------------------------------

  peersWithChunk(hash: string): PeerSession[] {
    const holders = this.current.placement.get(hash)?.holders ?? [];
    const out: PeerSession[] = [];
    for (const deviceId of holders) {
      const peer = this.peers.get(deviceId);
      if (peer?.isOpen) out.push(peer);
    }
    // A member may hold a chunk it has not announced yet (announcements are
    // operations and can lag), so fall back to asking everyone.
    if (out.length === 0) {
      for (const peer of this.peers.values()) if (peer.isOpen) out.push(peer);
    }
    return out;
  }

  peersWithRoom(size: number): PeerSession[] {
    const plan = planFor(this.current, 'placement-probe', size, this.onlineIds());
    const ranked: PeerSession[] = [];
    for (const deviceId of plan.targets) {
      const peer = this.peers.get(deviceId);
      if (peer?.isOpen) ranked.push(peer);
    }
    for (const peer of this.peers.values()) {
      if (!peer.isOpen || ranked.includes(peer)) continue;
      const free = peer.remoteStatus?.freeBytes ?? 0;
      if (free >= size) ranked.push(peer);
    }
    return ranked;
  }

  async append(payload: OpPayload): Promise<Operation> {
    const op = await this.log!.append(payload);
    this.rebuild();
    this.broadcastOps([op]);
    return op;
  }

  scheduleReplication(hashes: string[]): void {
    for (const hash of hashes) this.replicationQueue.add(hash);
    void this.runReplication();
  }

  // --- internals --------------------------------------------------------

  private async openGroup(group: LocalGroupConfig): Promise<void> {
    await fs.mkdir(group.storageRoot, { recursive: true });

    this.store = new ChunkStore({
      root: group.storageRoot,
      contributionBytes: group.contributionBytes,
      cacheBytes: group.cacheBytes,
      reserveContribution: this.opts.reserveContribution,
    });
    this.store.useContentKey(() => this.contentKey());
    await this.store.open();
    await this.store.clearStaging();

    this.transfers = this.createTransferManager(this.store);

    this.log = new OperationLog(path.join(this.opts.dataDir, `oplog-${group.groupId}.jsonl`), {
      deviceId: this.identity.deviceId,
      publicKey: this.identity.publicKey,
      privateKey: this.identity.privateKey,
    });
    this.log.on('warning', (message: string) => this.emit('notice', { level: 'warn', message }));
    this.log.on('error', (err: Error) => this.emit('alert', { message: String(err) }));
    await this.log.load();
    this.current = materialize(this.log.all(), group.groupId);

    const handshake = this.handshakeOptions();
    this.listener = new PeerListener({ ...handshake, port: group.tcpPort });
    this.listener.on('peer', (peer: PeerSession) => this.adoptPeer(peer));
    this.listener.on('refused', (info: { address?: string; error: string }) => {
      this.emit('notice', { level: 'info', message: `Refused a connection from ${info.address}: ${info.error}` });
    });
    this.listener.on('error', (err: Error) => this.emit('alert', { message: `Peer listener: ${err.message}` }));
    const port = await this.listener.start();
    if (group.tcpPort !== port) {
      group.tcpPort = port;
      await this.opts.profileStore.save(this.profile);
    }

    if (group.lanDiscovery) {
      this.discovery = new LanDiscovery({
        groupId: group.groupId,
        deviceId: this.identity.deviceId,
        signingPublicKey: this.identity.publicKey,
        signingPrivateKey: this.identity.privateKey,
        displayName: this.profile.deviceName,
        tcpPort: port,
        discoveryPort: group.discoveryPort,
      });
      this.discovery.on('peer', (found: DiscoveredPeer) => this.onDiscovered(found));
      this.discovery.on('notice', (message: string) =>
        this.emit('notice', { level: 'info', message }),
      );
      await this.discovery.start().catch((err) => {
        this.emit('notice', { level: 'warn', message: `Local discovery unavailable: ${err.message}` });
      });
    }

    if (group.rendezvous) this.startRendezvous(group);

    this.maintenanceTimer = setInterval(() => void this.maintenance(), 20_000);
    this.reconnectTimer = setInterval(() => void this.reconnectKnownPeers(), 30_000);
    void this.reconnectKnownPeers();
  }

  private createTransferManager(store: ChunkStore): TransferManager {
    const transfers = new TransferManager({
      store,
      contentKey: () => this.contentKey(),
      maxParallel: this.profile.ui.maxParallelTransfers,
    });
    transfers.on('progress', (progress: TransferProgress) => this.emit('transfer', progress));
    transfers.on('declined', (info: { reason?: string }) => {
      this.emit('notice', { level: 'info', message: `A member declined data: ${info.reason}` });
    });
    return transfers;
  }

  private startRendezvous(group: LocalGroupConfig): void {
    this.rendezvous = new RendezvousClient({
      url: group.rendezvous!,
      groupId: group.groupId,
      deviceId: this.identity.deviceId,
      signingPublicKey: this.identity.publicKey,
      signingPrivateKey: this.identity.privateKey,
      displayName: this.profile.deviceName,
      addresses: localAddresses(this.peerPort),
    });
    this.rendezvous.on('peers', (records: Array<{ deviceId: DeviceId; addresses: string[] }>) => {
      for (const record of records) {
        if (record.deviceId === this.identity.deviceId) continue;
        if (!this.current.members.has(record.deviceId)) continue;
        if (this.peers.get(record.deviceId)?.isOpen) continue;
        void this.connectVia(record);
      }
    });
    this.rendezvous.on('incoming', (message: { from: DeviceId; session: string }) => {
      // An unapproved device can only proceed to the join.request handler,
      // which verifies the signed invite before exposing or changing group data.
      void this.acceptRelay(message);
    });
    this.rendezvous.on('offline', (reason: string) => {
      this.emit('notice', { level: 'info', message: `Rendezvous service unreachable: ${reason}` });
    });
    this.rendezvous.on('serviceError', (error: Error) => {
      this.emit('notice', { level: 'info', message: `Rendezvous relay: ${error.message}` });
    });
    void this.rendezvous.start();
  }

  private handshakeOptions() {
    const group = this.requireGroup();
    return {
      groupId: group.groupId,
      deviceId: this.identity.deviceId,
      signingPublicKey: this.identity.publicKey,
      signingPrivateKey: this.identity.privateKey,
      displayName: this.profile.deviceName,
      authorize: (peer: { deviceId: DeviceId; signingPublicKey: string }) => {
        const member = this.current.members.get(peer.deviceId);
        if (member && !member.removedAt) {
          // Guard against someone reusing a member's device id with a new key.
          return member.signingPublicKey === peer.signingPublicKey;
        }
        // Not a member yet: allowed only so a join request can be presented.
        // The request handler refuses everything else from non-members.
        return true;
      },
    };
  }

  private async onDiscovered(found: DiscoveredPeer): Promise<void> {
    this.lastSeen.set(found.deviceId, found.seenAt);
    const existing = this.peers.get(found.deviceId);
    if (existing?.isOpen) return;
    const member = this.current.members.get(found.deviceId);
    const pending = this.profile.group?.joinPending;
    if (!member && !pending) return; // ignore strangers unless we are trying to join
    await this.dial(`${found.address}:${found.port}`, { allowNonMember: !!pending });
  }

  private async connectVia(record: { deviceId: DeviceId; addresses: string[] }): Promise<void> {
    for (const address of record.addresses) {
      const peer = await this.dial(address, { quiet: true });
      if (peer) return;
    }
    // Direct addresses failed, so fall back to the relay if one is configured.
    if (!this.rendezvous?.connected) return;
    try {
      const socket = await this.rendezvous.openRelay(record.deviceId);
      const peer = await adoptSocket(socket, this.handshakeOptions(), 'initiator', 'relay');
      this.adoptPeer(peer);
    } catch (err) {
      this.emit('notice', {
        level: 'info',
        message: `Could not reach ${record.deviceId} directly or by relay: ${String(err)}`,
      });
    }
  }

  private async acceptRelay(message: { from: DeviceId; session: string }): Promise<void> {
    if (!this.rendezvous) return;
    try {
      const socket = await this.rendezvous.acceptRelay(message.session);
      const peer = await adoptSocket(socket, this.handshakeOptions(), 'responder', 'relay');
      this.adoptPeer(peer);
    } catch (err) {
      this.emit('notice', { level: 'info', message: `Relay handshake failed: ${String(err)}` });
    }
  }

  private async dial(
    address: string,
    opts: { allowNonMember?: boolean; quiet?: boolean } = {},
  ): Promise<PeerSession | null> {
    if (this.dialing.has(address)) return null;
    this.dialing.add(address);
    try {
      const peer = await dialPeer(address, this.handshakeOptions());
      this.adoptPeer(peer);
      return peer;
    } catch (err) {
      if (!opts.quiet) {
        this.emit('notice', { level: 'info', message: `Could not connect to ${address}: ${String(err)}` });
      }
      return null;
    } finally {
      this.dialing.delete(address);
    }
  }

  private adoptPeer(peer: PeerSession): void {
    const existing = this.peers.get(peer.deviceId);
    if (existing?.isOpen && existing !== peer) {
      // Two sides dialled at once. Keep one deterministically so both agree.
      const keepExisting = this.identity.deviceId < peer.deviceId;
      if (keepExisting) {
        peer.close('duplicate connection');
        return;
      }
      existing.close('replaced by a newer connection');
    }

    this.peers.set(peer.deviceId, peer);
    this.lastSeen.set(peer.deviceId, Date.now());
    this.offlineNotified.delete(peer.deviceId);

    peer.onRequest((message, blob, session) => this.handleRequest(message, blob, session));
    peer.on('close', () => {
      if (this.peers.get(peer.deviceId) === peer) this.peers.delete(peer.deviceId);
      this.lastSeen.set(peer.deviceId, Date.now());
      this.emit('peers');
      this.notifyOffline(peer.deviceId);
    });
    peer.on('error', () => undefined);

    this.emit('peers');
    peer.notify(this.statusMessage());
    void this.syncWithPeer(peer);
    void peer.ping().catch(() => undefined);

    // Share addresses so members who only know one PC learn about the rest.
    const records = [...this.current.members.values()]
      .filter((m) => !m.removedAt && m.deviceId !== peer.deviceId)
      .map((m) => ({
        deviceId: m.deviceId,
        addresses: this.peers.get(m.deviceId)?.address ? [this.peers.get(m.deviceId)!.address!] : [],
      }))
      .filter((r) => r.addresses.length > 0);
    if (records.length) peer.notify({ m: 'peers.share', peers: records });
  }

  private statusMessage(): WireMessage {
    return {
      m: 'status',
      storedBytes: this.storedBytesCached,
      contributionBytes: this.profile.group?.contributionBytes ?? 0,
      freeBytes: this.store?.freeContribution() ?? 0,
      paused: this.profile.group?.contributionPaused ?? false,
      pinnedCount: this.store?.pinnedHashes().length ?? 0,
      appVersion: this.opts.appVersion,
    };
  }

  private get storedBytesCached(): number {
    let bytes = 0;
    for (const hash of this.store?.pinnedHashes() ?? []) bytes += this.store.sizeOf(hash) ?? 0;
    return bytes;
  }

  private async handleRequest(
    message: Envelope,
    blob: Buffer | undefined,
    peer: PeerSession,
  ): Promise<{ body: WireMessage; blob?: Buffer } | void> {
    const isMember = this.isActiveMember(peer.deviceId);

    if (message.m === 'join.request') {
      return this.handleJoinRequest(message, peer);
    }
    if (!isMember) {
      return { body: { m: 'error', reason: 'you are not an approved member of this group' } };
    }

    switch (message.m) {
      case 'status':
        return;

      case 'peers.share': {
        const shared = (message.peers ?? []) as Array<{ deviceId: DeviceId; addresses: string[] }>;
        const group = this.requireGroup();
        let changed = false;
        for (const record of shared) {
          for (const address of record.addresses) {
            if (!group.knownPeers.includes(address)) {
              group.knownPeers.push(address);
              changed = true;
            }
          }
        }
        if (changed) await this.opts.profileStore.save(this.profile);
        return;
      }

      case 'sync.have': {
        const theirs = (message.have ?? {}) as Record<string, number>;
        const { ops, more } = this.log!.exportSince(theirs);
        return { body: { m: 'sync.ops', ops, more } };
      }

      case 'sync.ops': {
        await this.ingestOps((message.ops ?? []) as Operation[]);
        return;
      }

      case 'chunk.query': {
        const hashes = ((message.hashes ?? []) as string[]).filter((h) => this.store.has(h));
        return { body: { m: 'chunk.held', hashes } };
      }

      case 'chunk.get': {
        const hash = message.hash as string;
        const offset = Number(message.offset ?? 0);
        const length = Number(message.length ?? 0);
        const encrypted = await this.store.readEncrypted(hash);
        if (!encrypted) return { body: { m: 'chunk.missing', hash } };
        const slice = encrypted.subarray(offset, Math.min(encrypted.length, offset + length));
        return {
          body: {
            m: 'chunk.data',
            hash,
            offset,
            total: encrypted.length,
            eof: offset + slice.length >= encrypted.length,
          },
          blob: slice,
        };
      }

      case 'chunk.offer': {
        const hash = message.hash as string;
        const size = Number(message.size ?? 0);
        if (this.store.has(hash)) return { body: { m: 'chunk.stored', hash, size } };
        const group = this.requireGroup();
        if (group.contributionPaused) {
          return {
            body: {
              m: 'chunk.refuse',
              hash,
              reason: 'this member has paused their storage contribution',
              freeBytes: 0,
            },
          };
        }
        if (size > this.store.freeContribution()) {
          return {
            body: {
              m: 'chunk.refuse',
              hash,
              reason: 'approved storage contribution is full',
              freeBytes: this.store.freeContribution(),
            },
          };
        }
        const partial = await this.partialSize(hash);
        return { body: { m: 'chunk.accept', hash, from: partial } };
      }

      case 'chunk.put': {
        const hash = message.hash as string;
        const offset = Number(message.offset ?? 0);
        const eof = Boolean(message.eof);
        if (!blob) return { body: { m: 'chunk.error', hash, reason: 'no data in the frame' } };
        const partPath = this.store.stagingPath(`in-${hash}.part`);
        try {
          await appendAt(partPath, blob, offset);
          if (!eof) return { body: { m: 'chunk.accept', hash, from: offset + blob.length } };
          const encrypted = await fs.readFile(partPath);
          const { decryptChunk } = await import('./crypto/content');
          const plaintext = decryptChunk(this.contentKey(), hash, encrypted);
          await this.store.putPinned(hash, plaintext);
          await fs.rm(partPath, { force: true });
          await this.log!.append({ t: 'chunk.have', hashes: [hash], sizes: [plaintext.length] });
          this.rebuild();
          peer.notify(this.statusMessage());
          return { body: { m: 'chunk.stored', hash, size: plaintext.length } };
        } catch (err) {
          if (err instanceof QuotaExceededError) {
            return {
              body: {
                m: 'chunk.refuse',
                hash,
                reason: err.message,
                freeBytes: this.store.freeContribution(),
              },
            };
          }
          return { body: { m: 'chunk.error', hash, reason: String(err) } };
        }
      }

      case 'join.accepted': {
        const group = this.requireGroup();
        if (group.joinPending) {
          group.joinPending = false;
          await this.opts.profileStore.save(this.profile);
          await this.publishStorageState();
          this.emit('notice', { level: 'info', message: 'Your group membership was approved.' });
        }
        return;
      }

      case 'join.rejected': {
        this.emit('alert', {
          message: `The group declined this PC's join request: ${message.reason ?? 'no reason given'}`,
        });
        return;
      }

      default:
        return { body: { m: 'error', reason: `unsupported message "${message.m}"` } };
    }
  }

  private async handleJoinRequest(
    message: Envelope,
    peer: PeerSession,
  ): Promise<{ body: WireMessage }> {
    try {
      const token = decodeInvite(String(message.invite ?? ''));
      if (token.groupId !== this.current.groupId) {
        return { body: { m: 'join.rejected', reason: 'that invite is for a different group' } };
      }
      if (inviteExpired(token)) {
        return { body: { m: 'join.rejected', reason: 'that invite has expired' } };
      }
      if (this.current.usedInvites.has(token.inviteId)) {
        return { body: { m: 'join.rejected', reason: 'that invite has already been used' } };
      }
      const inviter = this.current.members.get(token.inviter);
      if (!inviter || inviter.removedAt) {
        return { body: { m: 'join.rejected', reason: 'the member who issued that invite is no longer in the group' } };
      }
      if (!memberCan(this.current, token.inviter, 'manage_members')) {
        return { body: { m: 'join.rejected', reason: 'the member who issued that invite cannot add members' } };
      }
      if (peer.info.signingPublicKey !== String(message.signingPublicKey ?? '')) {
        return { body: { m: 'join.rejected', reason: 'the request was not signed by the connecting device' } };
      }

      if (this.isActiveMember(peer.deviceId)) {
        return { body: { m: 'join.accepted', role: this.current.members.get(peer.deviceId)!.role, groupId: this.current.groupId } };
      }

      const record: JoinRequestRecord = {
        deviceId: peer.deviceId,
        displayName: String(message.displayName ?? peer.info.displayName),
        signingPublicKey: peer.info.signingPublicKey,
        inviteId: token.inviteId,
        role: token.role,
        requestedAt: Date.now(),
      };
      this.joinRequests.set(record.deviceId, record);
      this.emit('joinRequest', record);
      this.emit('state');

      return {
        body: {
          m: 'join.pending',
          message: 'Your request was received. An admin needs to approve it.',
        },
      };
    } catch (err) {
      return { body: { m: 'join.rejected', reason: String(err) } };
    }
  }

  private isActiveMember(deviceId: DeviceId): boolean {
    const member = this.current.members.get(deviceId);
    return !!member && !member.removedAt;
  }

  private async partialSize(hash: string): Promise<number> {
    try {
      return (await fs.stat(this.store.stagingPath(`in-${hash}.part`))).size;
    } catch {
      return 0;
    }
  }

  private async syncWithPeer(peer?: PeerSession): Promise<void> {
    if (!peer?.isOpen || !this.log) return;
    try {
      // Pull: each round asks with our updated position, so the peer keeps
      // sending bounded batches until we have everything it holds.
      for (let round = 0; round < 10_000; round += 1) {
        const response = await peer.request({ m: 'sync.have', have: this.log.haveMap() }, { timeoutMs: 60_000 });
        const body = response.body as { m: string; ops?: Operation[]; more?: boolean };
        if (body.m !== 'sync.ops') return;
        await this.ingestOps(body.ops ?? []);
        if (!body.more) break;
      }
      // Push: the peer's own position is not known here, so everything we hold
      // is offered in bounded batches instead of one oversized frame.
      await this.pushOps(peer);
    } catch (err) {
      this.emit('notice', {
        level: 'info',
        message: `Sync with ${peer.info.displayName} did not finish: ${String(err)}`,
      });
    }
  }

  /**
   * Offer every operation we hold, split into frames that stay under the
   * channel limit. A single oversized operation still goes out alone; the
   * channel will refuse it loudly instead of dropping the connection midway
   * through a batch of unrelated operations.
   */
  private async pushOps(peer: PeerSession): Promise<void> {
    if (!this.log) return;
    let batch: Operation[] = [];
    let bytes = 0;
    const flush = async (more: boolean): Promise<void> => {
      if (!batch.length) return;
      peer.notify({ m: 'sync.ops', ops: batch, more });
      batch = [];
      bytes = 0;
      await peer.waitForDrain();
    };
    for (const op of this.log.all()) {
      const size = serializedSize(op);
      if (batch.length > 0 && bytes + size > SYNC_BUDGET_BYTES) await flush(true);
      batch.push(op);
      bytes += size;
    }
    await flush(false);
  }

  private async ingestOps(ops: Operation[]): Promise<void> {
    if (!ops.length || !this.log) return;
    const keyFor = (author: DeviceId): string | undefined => {
      const member = this.current.members.get(author);
      if (member) return member.signingPublicKey;
      // The founding operation carries its own key, and so does member.add.
      for (const op of ops) {
        if (op.payload.t === 'group.create' && op.payload.founder === author) {
          return op.payload.founderKey;
        }
        if (op.payload.t === 'member.add' && op.payload.deviceId === author) {
          return op.payload.signingPublicKey;
        }
      }
      return undefined;
    };

    // Several passes let a batch that introduces a member and then carries that
    // member's own operations settle without needing a second round trip.
    let remaining = ops;
    for (let pass = 0; pass < 3 && remaining.length; pass += 1) {
      const result = await this.log.merge(remaining, keyFor);
      if (result.accepted.length) this.current = materialize(this.log.all(), this.current.groupId);
      if (!result.rejected.length) break;
      const stillRejected = result.rejected.map((r) => r.op);
      if (stillRejected.length === remaining.length && result.accepted.length === 0) {
        for (const { op, reason } of result.rejected.slice(0, 3)) {
          this.emit('notice', { level: 'warn', message: `Ignored a change from ${op.author}: ${reason}` });
        }
        break;
      }
      remaining = stillRejected;
    }

    this.rebuildSoon();
    this.scheduleReplication(this.underReplicatedLocalChunks());
  }

  private broadcastOps(ops: Operation[]): void {
    for (const peer of this.peers.values()) {
      if (peer.isOpen && this.isActiveMember(peer.deviceId)) {
        peer.notify({ m: 'sync.ops', ops, more: false });
      }
    }
  }

  /**
   * Recompute the shared state from the log right now.
   *
   * This is synchronous on purpose: a member who creates a folder and then
   * immediately writes into it must see their own change, so local writes can
   * never be deferred.
   */
  private rebuild(): void {
    if (!this.log) return;
    if (this.rebuildTimer) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = undefined;
    }
    this.current = materialize(this.log.all(), this.current.groupId);
    this.emit('state');
    this.checkConflicts();
  }

  /**
   * Coalesce a burst of incoming operations into one recomputation. A sync with
   * a peer that has been offline for a week can deliver thousands of
   * operations; replaying the log once per batch keeps the UI responsive.
   */
  private rebuildSoon(): void {
    if (!this.log || this.rebuildTimer) return;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = undefined;
      this.rebuild();
    }, 40);
  }

  private lastConflictCount = 0;
  private checkConflicts(): void {
    const count = this.conflicts().length;
    if (count > this.lastConflictCount) {
      this.emit('conflict', this.conflicts());
    }
    this.lastConflictCount = count;
  }

  private underReplicatedLocalChunks(): string[] {
    const want = Math.max(1, this.current.settings.replicationFactor);
    const out: string[] = [];
    for (const hash of this.store?.pinnedHashes() ?? []) {
      const holders = (this.current.placement.get(hash)?.holders ?? []).filter(
        (h) => !this.current.members.get(h)?.removedAt,
      );
      if (holders.length < want) out.push(hash);
    }
    return out;
  }

  /** Push local chunks out until the group's replication target is met. */
  private async runReplication(): Promise<void> {
    if (this.replicating || !this.log) return;
    this.replicating = true;
    try {
      for (const hash of [...this.replicationQueue]) {
        this.replicationQueue.delete(hash);
        const plaintext = await this.store.read(hash);
        if (!plaintext) continue;
        const plan = planFor(this.current, hash, plaintext.length, this.onlineIds());
        if (plan.deficit <= 0) continue;
        for (const target of plan.targets) {
          if (target === this.identity.deviceId) continue;
          const peer = this.peers.get(target);
          if (!peer?.isOpen) continue;
          try {
            await this.transfers.pushChunk(hash, plaintext, peer);
          } catch (err) {
            this.emit('notice', {
              level: 'info',
              message: `Could not copy data to ${peer.info.displayName}: ${String(err)}`,
            });
          }
        }
      }
    } finally {
      this.replicating = false;
    }
  }

  private async maintenance(): Promise<void> {
    if (!this.log) return;
    for (const peer of this.peers.values()) {
      if (!peer.isOpen) continue;
      void peer.ping().catch(() => peer.close('no response to ping'));
      peer.notify(this.statusMessage());
    }
    await this.publishStorageState();
    this.scheduleReplication(this.underReplicatedLocalChunks());
    await this.collectGarbage();
    this.warnLowStorage();
    this.emit('peers');
  }

  private async publishStorageState(withdrawing?: boolean): Promise<void> {
    if (!this.log || !this.isActiveMember(this.identity.deviceId)) return;
    const group = this.requireGroup();
    const usage = await this.store.usage();
    const member = this.current.members.get(this.identity.deviceId);
    const unchanged =
      member &&
      member.contributionBytes === group.contributionBytes &&
      member.storedBytes === usage.pinnedBytes &&
      member.contributionPaused === group.contributionPaused &&
      member.withdrawing === (withdrawing ?? member.withdrawing);
    if (unchanged) return;
    await this.log.append({
      t: 'member.storage',
      deviceId: this.identity.deviceId,
      contributionBytes: group.contributionBytes,
      storedBytes: usage.pinnedBytes,
      paused: group.contributionPaused,
      withdrawing: withdrawing ?? member?.withdrawing ?? false,
    });
    this.rebuild();
  }

  private async collectGarbage(): Promise<void> {
    if (!this.log) return;
    const referenced = referencedChunks(this.current);
    const result = await this.store.collectGarbage(referenced);
    if (result.removed > 0) {
      // The placement map only learns about the loss through this operation.
      await this.log.append({ t: 'chunk.dropped', hashes: result.hashes });
      this.emit('notice', {
        level: 'info',
        message: `Reclaimed ${result.freed} bytes from ${result.removed} chunk(s) no longer in the drive.`,
      });
    }
  }

  private warnLowStorage(): void {
    if (!this.profile.ui.notifications.lowStorage) return;
    const free = this.store?.freeContribution() ?? 0;
    const total = this.profile.group?.contributionBytes ?? 0;
    if (total > 0 && free < total * 0.05) {
      this.emit('alert', {
        message: 'This PC has nearly filled the storage it contributed to the group.',
      });
    }
  }

  private notifyOffline(deviceId: DeviceId): void {
    if (!this.profile.ui.notifications.offlineHosts) return;
    if (this.offlineNotified.has(deviceId)) return;
    this.offlineNotified.add(deviceId);
    const name = this.current.members.get(deviceId)?.displayName ?? deviceId;
    const risk = this.removalImpact(deviceId);
    this.emit('alert', {
      message:
        risk.chunks > 0
          ? `${name} went offline. ${risk.files.length} file(s) are temporarily unavailable.`
          : `${name} went offline. All files are still available from other members.`,
    });
  }

  private async reconnectKnownPeers(): Promise<void> {
    const group = this.profile?.group;
    if (!group) return;
    for (const address of group.knownPeers) {
      await this.dial(address, { quiet: true });
    }
    this.discovery?.announce();
  }

  private reachableAddresses(): string[] {
    const out = new Set(localAddresses(this.peerPort));
    for (const peer of this.peers.values()) {
      if (peer.address) out.add(peer.address);
    }
    return [...out];
  }

  private requireGroup(): LocalGroupConfig {
    if (!this.profile?.group) throw new Error('This PC has not joined a group yet.');
    return this.profile.group;
  }

  private requireCapability(capability: Capability): void {
    if (!this.can(capability)) {
      throw new Error(`Your role does not allow you to ${capability.replace('_', ' ')}.`);
    }
  }

  private async saveSecrets(patch: Record<string, string>): Promise<void> {
    const current = await this.opts.vault.load();
    await this.opts.vault.save({ ...current, ...patch });
  }
}

function groupStoragePath(selectedPath: string, groupId: string): string {
  const resolved = path.resolve(selectedPath);
  if (process.platform !== 'win32') return resolved;
  const root = path.win32.parse(selectedPath).root;
  if (root && path.win32.resolve(selectedPath).toLowerCase() === root.toLowerCase()) {
    return path.win32.join(root, 'Helix Storage', groupId);
  }
  return resolved;
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
