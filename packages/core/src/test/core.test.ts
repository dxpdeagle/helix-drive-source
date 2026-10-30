import { strict as assert } from 'node:assert';
import test from 'node:test';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

import { generateDeviceIdentity, deviceIdFromPublicKey } from '../crypto/identity';
import { generateContentKey, encryptChunk, decryptChunk } from '../crypto/content';
import { SecureChannel } from '../crypto/channel';
import { createInvite, decodeInvite, encodeInvite } from '../crypto/invite';
import { OperationLog } from '../oplog/log';
import { materialize, ROOT_ID, resolvePath, liveChildren } from '../oplog/state';
import { ChunkStore, QuotaExceededError } from '../storage/chunkstore';
import { planFor, rendezvousWeight } from '../storage/placement';
import { HelixNode } from '../node';
import { DriveCatalogStore, ProfileStore, FileVault, defaultProfile, normalizeDriveName } from '../config';
import { sha256hex } from '../ids';

async function tempDir(label: string): Promise<string> {
  const dir = path.join(os.tmpdir(), `helix-test-${label}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

test('drive catalog preserves independent entries and rejects corruption without overwriting it', async () => {
  const dir = await tempDir('catalog');
  const file = path.join(dir, 'drives.json');
  const catalog = new DriveCatalogStore(file);
  assert.deepEqual(await catalog.load(), { version: 1, drives: [] });
  const value = { version: 1 as const, activeGroupId: 'a', drives: [
    { groupId: 'a', name: 'A', storageKey: 'legacy' },
    { groupId: 'b', name: 'B', storageKey: 'a'.repeat(64) },
  ] };
  await catalog.save(value);
  assert.deepEqual(await catalog.load(), value);
  await fs.writeFile(file, '{broken');
  await assert.rejects(catalog.load());
  assert.equal(await fs.readFile(file, 'utf8'), '{broken', 'invalid catalog remains recoverable');
});

test('drive names normalize whitespace and reject unsafe or overlong values', async () => {
  assert.equal(normalizeDriveName('  Family   Drive  '), 'Family Drive');
  assert.throws(() => normalizeDriveName('  '), /Drive names must be/);
  assert.throws(() => normalizeDriveName('Bad:Name'), /Drive names must be/);
  assert.throws(() => normalizeDriveName('x'.repeat(65)), /Drive names must be/);
  const dir = await tempDir('catalog-invalid-name');
  const file = path.join(dir, 'drives.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, drives: [{ groupId: 'g', name: 'Bad/Name', storageKey: 'legacy' }] }));
  await assert.rejects(new DriveCatalogStore(file).load(), /invalid drive name/);
  assert.match(await fs.readFile(file, 'utf8'), /Bad\/Name/, 'invalid catalog remains recoverable');
});

test('invalid profile JSON is surfaced and never replaced by a blank profile', async () => {
  const dir = await tempDir('profile-corrupt');
  const file = path.join(dir, 'profile.json');
  await fs.writeFile(file, '{broken');
  await assert.rejects(new ProfileStore(file).load('device'));
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
  assert.equal(defaultProfile('device').version, 1);
});

test('two drive node contexts keep group identity, content keys, profiles and storage roots separate', async () => {
  const dir = await tempDir('multi-drive-isolation');
  const make = (name: string) => new HelixNode({
    dataDir: path.join(dir, 'logs'), profileStore: new ProfileStore(path.join(dir, name, 'profile.json')),
    vault: new FileVault(path.join(dir, name, 'secrets.bin')), appVersion: 'test', deviceName: name,
  });
  const a = make('alpha'); const b = make('beta');
  try {
    await a.start(); await b.start();
    await a.createGroup({ groupName: 'Alpha', displayName: 'Alpha PC', storageRoot: path.join(dir, 'disk-a'), contributionBytes: 0, lanDiscovery: false });
    await b.createGroup({ groupName: 'Beta', displayName: 'Beta PC', storageRoot: path.join(dir, 'disk-b'), contributionBytes: 0, lanDiscovery: false });
    assert.notEqual(a.groupConfig?.groupId, b.groupConfig?.groupId);
    assert.notEqual(a.groupConfig?.storageRoot, b.groupConfig?.storageRoot);
    const aSecrets = await new FileVault(path.join(dir, 'alpha', 'secrets.bin')).load();
    const bSecrets = await new FileVault(path.join(dir, 'beta', 'secrets.bin')).load();
    assert.notEqual(aSecrets.contentKey, bSecrets.contentKey);
    assert.equal((await new ProfileStore(path.join(dir, 'alpha', 'profile.json')).load('x')).group?.groupName, 'Alpha');
    assert.equal((await new ProfileStore(path.join(dir, 'beta', 'profile.json')).load('x')).group?.groupName, 'Beta');
  } finally { await a.stop(); await b.stop(); }
});

test('device ids are derived from the signing key', () => {
  const identity = generateDeviceIdentity();
  assert.equal(deviceIdFromPublicKey(identity.publicKey), identity.deviceId);
  assert.notEqual(generateDeviceIdentity().deviceId, identity.deviceId);
});

test('chunk encryption round-trips and is convergent within a group', () => {
  const key = generateContentKey();
  const plaintext = randomBytes(4096);
  const hash = sha256hex(plaintext);
  const a = encryptChunk(key, hash, plaintext);
  const b = encryptChunk(key, hash, plaintext);
  assert.deepEqual(a, b, 'identical data must encrypt identically so it is stored once');
  assert.deepEqual(decryptChunk(key, hash, a), plaintext);

  const otherGroup = generateContentKey();
  assert.throws(() => decryptChunk(otherGroup, hash, a), 'another group must not be able to read it');
});

test('secure channel authenticates both devices and refuses outsiders', async () => {
  const alice = generateDeviceIdentity();
  const bob = generateDeviceIdentity();
  const groupId = 'abcdef';

  const known = new Set([alice.deviceId, bob.deviceId]);
  const optsFor = (id: typeof alice, name: string) => ({
    groupId,
    deviceId: id.deviceId,
    signingPublicKey: id.publicKey,
    signingPrivateKey: id.privateKey,
    displayName: name,
    authorize: (peer: { deviceId: string }) => known.has(peer.deviceId),
  });

  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;

  const accepted = new Promise<SecureChannel>((resolve, reject) => {
    server.once('connection', (socket) => {
      SecureChannel.open(socket, optsFor(bob, 'Bob'), 'responder').then(resolve, reject);
    });
  });

  const clientSocket = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSocket.once('connect', () => resolve()));
  const client = await SecureChannel.open(clientSocket, optsFor(alice, 'Alice'), 'initiator');
  const host = await accepted;

  assert.equal(client.peer.deviceId, bob.deviceId);
  assert.equal(host.peer.deviceId, alice.deviceId);

  const gotJson = new Promise((resolve) => host.once('message', resolve));
  client.send({ m: 'ping', t: 1 });
  assert.deepEqual(await gotJson, { kind: 'json', body: { m: 'ping', t: 1 } });

  const payload = randomBytes(200_000);
  const gotBlob = new Promise<{ kind: string; blob: Buffer }>((resolve) =>
    host.once('message', (msg) => resolve(msg)),
  );
  client.sendBlob({ m: 'chunk.data', hash: 'x' }, payload);
  const blobMessage = await gotBlob;
  assert.equal(blobMessage.kind, 'blob');
  assert.deepEqual(blobMessage.blob, payload, 'large blobs must survive framing intact');

  // An unknown device must be rejected even though it speaks the protocol.
  const outsider = generateDeviceIdentity();
  const refused = new Promise<unknown>((resolve) => {
    server.once('connection', (socket) => {
      SecureChannel.open(socket, optsFor(bob, 'Bob'), 'responder').then(
        () => resolve(null),
        (err) => resolve(err),
      );
    });
  });
  const outsiderSocket = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => outsiderSocket.once('connect', () => resolve()));
  await SecureChannel.open(outsiderSocket, optsFor(outsider, 'Nobody'), 'initiator').catch(
    () => undefined,
  );
  assert.ok((await refused) instanceof Error, 'a non-member handshake must fail');

  client.close();
  host.close();
  outsiderSocket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('invites are signed and tamper-evident', () => {
  const inviter = generateDeviceIdentity();
  const token = createInvite({
    groupId: 'g1',
    groupName: 'Friends',
    contentKey: generateContentKey(),
    inviter: inviter.deviceId,
    inviterName: 'Ada',
    inviterKey: inviter.publicKey,
    inviterPrivateKey: inviter.privateKey,
    bootstrap: ['192.168.1.5:47600'],
  });
  const encoded = encodeInvite(token);
  assert.equal(decodeInvite(encoded).groupId, 'g1');

  const tampered = { ...token, role: 'admin' as const };
  assert.throws(() => decodeInvite(encodeInvite(tampered)), /signature/i);
});

test('operation log rejects forged and out-of-order operations', async () => {
  const dir = await tempDir('oplog');
  const founder = generateDeviceIdentity();
  const outsider = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), founder);
  await log.load();

  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: founder.deviceId,
    founderKey: founder.publicKey,
    founderName: 'Ada',
  });

  const genuine = log.all()[0];
  const forged = { ...genuine, author: outsider.deviceId, id: `${outsider.deviceId}:1` };
  const result = await log.merge([forged], () => outsider.publicKey);
  assert.equal(result.accepted.length, 0);
  assert.match(result.rejected[0].reason, /signature/);

  // A properly signed operation that skips a sequence number must still be
  // held back, otherwise a peer could hide operations from us.
  const parallel = new OperationLog(path.join(dir, 'parallel.jsonl'), founder);
  await parallel.load();
  for (let i = 0; i < 3; i += 1) {
    await parallel.append({
      t: 'member.rename',
      deviceId: founder.deviceId,
      displayName: `Ada ${i}`,
    });
  }
  const gap = parallel.all()[2];
  assert.equal(gap.seq, 3);
  const gapResult = await log.merge([gap], () => founder.publicKey);
  assert.equal(gapResult.accepted.length, 0);
  assert.match(gapResult.rejected[0].reason, /out of order/);

  // Reloading from disk must reproduce the same log.
  const reloaded = new OperationLog(path.join(dir, 'ops.jsonl'), founder);
  await reloaded.load();
  assert.equal(reloaded.size, log.size);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a viewer cannot change the drive but an editor can', async () => {
  const dir = await tempDir('perm');
  const admin = generateDeviceIdentity();
  const viewer = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), admin);
  await log.load();

  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: admin.deviceId,
    founderKey: admin.publicKey,
    founderName: 'Ada',
  });
  await log.append({
    t: 'member.add',
    deviceId: viewer.deviceId,
    signingPublicKey: viewer.publicKey,
    displayName: 'Vic',
    role: 'viewer',
  });

  const viewerLog = new OperationLog(path.join(dir, 'viewer.jsonl'), viewer);
  await viewerLog.load();
  const attempt = await viewerLog.append({
    t: 'node.create',
    nodeId: 'a'.repeat(32),
    parentId: null,
    name: 'notes.txt',
    kind: 'file',
  });

  const state = materialize([...log.all(), attempt], 'g1');
  assert.equal(liveChildren(state, ROOT_ID).length, 0, 'a viewer write must be refused');
  assert.match(state.rejected[0].reason, /lacks the "write"/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('concurrent edits to one file are kept as a conflict, not overwritten', async () => {
  const dir = await tempDir('conflict');
  const ada = generateDeviceIdentity();
  const bob = generateDeviceIdentity();
  const adaLog = new OperationLog(path.join(dir, 'ada.jsonl'), ada);
  const bobLog = new OperationLog(path.join(dir, 'bob.jsonl'), bob);
  await adaLog.load();
  await bobLog.load();

  await adaLog.append({
    t: 'group.create',
    name: 'Friends',
    founder: ada.deviceId,
    founderKey: ada.publicKey,
    founderName: 'Ada',
  });
  await adaLog.append({
    t: 'member.add',
    deviceId: bob.deviceId,
    signingPublicKey: bob.publicKey,
    displayName: 'Bob',
    role: 'editor',
  });
  const nodeId = 'b'.repeat(32);
  await adaLog.append({ t: 'node.create', nodeId, parentId: null, name: 'plan.txt', kind: 'file' });
  await adaLog.append({
    t: 'file.version',
    nodeId,
    versionId: 'v0'.padEnd(32, '0'),
    size: 3,
    contentHash: 'h0',
    chunks: [],
    parents: [],
  });

  // Both edit starting from v0 without seeing each other.
  await adaLog.append({
    t: 'file.version',
    nodeId,
    versionId: 'v1'.padEnd(32, '1'),
    size: 5,
    contentHash: 'h1',
    chunks: [],
    parents: ['v0'.padEnd(32, '0')],
  });
  await bobLog.append({
    t: 'file.version',
    nodeId,
    versionId: 'v2'.padEnd(32, '2'),
    size: 7,
    contentHash: 'h2',
    chunks: [],
    parents: ['v0'.padEnd(32, '0')],
  });

  const merged = materialize([...adaLog.all(), ...bobLog.all()], 'g1');
  const node = merged.nodes.get(nodeId)!;
  assert.ok(node.currentVersionId, 'one version becomes current');
  assert.equal(node.conflictVersionIds?.length, 1, 'the other is preserved as a conflict');
  assert.equal(merged.versions.size, 3, 'no version is discarded');

  // A linear follow-up edit must simply advance, with no conflict flagged.
  const linear = materialize(
    [
      ...adaLog.all().slice(0, 4),
      {
        ...adaLog.all()[4],
        payload: {
          t: 'file.version' as const,
          nodeId,
          versionId: 'v9'.padEnd(32, '9'),
          size: 9,
          contentHash: 'h9',
          chunks: [],
          parents: ['v0'.padEnd(32, '0')],
        },
      },
    ],
    'g1',
  );
  assert.equal(linear.nodes.get(nodeId)?.conflictVersionIds, undefined);
  await fs.rm(dir, { recursive: true, force: true });
});

test('deleting puts items in the trash and restore brings them back', async () => {
  const dir = await tempDir('trash');
  const ada = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), ada);
  await log.load();
  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: ada.deviceId,
    founderKey: ada.publicKey,
    founderName: 'Ada',
  });
  const folder = 'c'.repeat(32);
  const file = 'd'.repeat(32);
  await log.append({ t: 'node.create', nodeId: folder, parentId: null, name: 'Photos', kind: 'dir' });
  await log.append({ t: 'node.create', nodeId: file, parentId: folder, name: 'a.jpg', kind: 'file' });

  let state = materialize(log.all(), 'g1');
  assert.ok(resolvePath(state, '/Photos/a.jpg'));

  await log.append({ t: 'node.delete', nodeId: folder });
  state = materialize(log.all(), 'g1');
  assert.equal(resolvePath(state, '/Photos'), null, 'trashed folders disappear from the drive');

  await log.append({ t: 'node.restore', nodeId: folder });
  state = materialize(log.all(), 'g1');
  assert.ok(resolvePath(state, '/Photos/a.jpg'), 'restoring a folder restores its contents');
  await fs.rm(dir, { recursive: true, force: true });
});

test('a move that would nest a folder inside itself is refused', async () => {
  const dir = await tempDir('cycle');
  const ada = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), ada);
  await log.load();
  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: ada.deviceId,
    founderKey: ada.publicKey,
    founderName: 'Ada',
  });
  const outer = 'e'.repeat(32);
  const inner = 'f'.repeat(32);
  await log.append({ t: 'node.create', nodeId: outer, parentId: null, name: 'Outer', kind: 'dir' });
  await log.append({ t: 'node.create', nodeId: inner, parentId: outer, name: 'Inner', kind: 'dir' });
  await log.append({ t: 'node.move', nodeId: outer, parentId: inner });

  const state = materialize(log.all(), 'g1');
  assert.equal(state.nodes.get(outer)?.parentId, ROOT_ID);
  assert.match(state.rejected.at(-1)!.reason, /inside itself/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('the chunk store never exceeds the approved contribution', async () => {
  const dir = await tempDir('store');
  const key = generateContentKey();
  const store = new ChunkStore({ root: dir, contributionBytes: 10_000, cacheBytes: 0 });
  store.useContentKey(() => key);
  await store.open();

  const first = randomBytes(4_000);
  const firstHash = sha256hex(first);
  await store.putPinned(firstHash, first);
  assert.deepEqual(await store.read(firstHash), first);

  const second = randomBytes(4_000);
  await store.putPinned(sha256hex(second), second);

  const third = randomBytes(4_000);
  await assert.rejects(
    () => store.putPinned(sha256hex(third), third),
    QuotaExceededError,
    'the store must refuse data beyond the approved limit',
  );

  const usage = await store.usage();
  assert.ok(usage.pinnedBytes <= 10_000, 'pinned bytes must stay within the limit');

  // Corrupt or mislabelled data from a peer must be rejected outright.
  await assert.rejects(
    () => store.putPinned('0'.repeat(64), randomBytes(16)),
    /does not match its hash/,
  );

  const freed = await store.collectGarbage(new Set([firstHash]));
  assert.equal(freed.removed, 1, 'unreferenced chunks are reclaimed');
  await fs.rm(dir, { recursive: true, force: true });
});

test('placement ranking is stable and skips members with no room', async () => {
  const dir = await tempDir('placement');
  const ada = generateDeviceIdentity();
  const bob = generateDeviceIdentity();
  const cleo = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), ada);
  await log.load();
  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: ada.deviceId,
    founderKey: ada.publicKey,
    founderName: 'Ada',
  });
  for (const [id, name] of [
    [bob, 'Bob'],
    [cleo, 'Cleo'],
  ] as const) {
    await log.append({
      t: 'member.add',
      deviceId: id.deviceId,
      signingPublicKey: id.publicKey,
      displayName: name,
      role: 'editor',
    });
  }

  const keys: Record<string, string> = {
    [ada.deviceId]: ada.publicKey,
    [bob.deviceId]: bob.publicKey,
    [cleo.deviceId]: cleo.publicKey,
  };

  // A contribution is self-declared: only the owner of a PC may say how much
  // of its disk the group may use.
  for (const [id, bytes] of [
    [bob, 1_000_000],
    [cleo, 10],
  ] as const) {
    const own = new OperationLog(path.join(dir, `${id.deviceId}.jsonl`), id);
    await own.load();
    await own.merge(log.all(), (author) => keys[author]);
    await own.append({
      t: 'member.storage',
      deviceId: id.deviceId,
      contributionBytes: bytes,
      storedBytes: 0,
      paused: false,
      withdrawing: false,
    });
    await log.merge(
      own.all().filter((op) => op.author === id.deviceId),
      (author) => keys[author],
    );
  }

  const state = materialize(log.all(), 'g1');
  assert.deepEqual(state.rejected, [], 'self-declared contributions must be accepted');
  assert.equal(state.members.get(bob.deviceId)?.contributionBytes, 1_000_000);

  const online = new Set([ada.deviceId, bob.deviceId, cleo.deviceId]);
  const plan = planFor(state, 'a'.repeat(64), 50_000, online);
  assert.ok(plan.targets.includes(bob.deviceId), 'a member with room is a target');
  assert.ok(!plan.targets.includes(cleo.deviceId), 'a member without room is skipped');

  const again = planFor(state, 'a'.repeat(64), 50_000, online);
  assert.deepEqual(plan.targets, again.targets, 'ranking must be deterministic');
  assert.notEqual(
    rendezvousWeight('a'.repeat(64), bob.deviceId),
    rendezvousWeight('b'.repeat(64), bob.deviceId),
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('an upload that never commits leaves no file behind', async () => {
  const dir = await tempDir('upload');
  const node = new HelixNode({
    dataDir: dir,
    profileStore: new ProfileStore(path.join(dir, 'profile.json')),
    vault: new FileVault(path.join(dir, 'vault.json'), 'test-passphrase'),
    appVersion: 'test',
    deviceName: 'PC-A',
  });
  await node.start();
  try {
    await node.createGroup({
      groupName: 'Uploads',
      displayName: 'Ada',
      storageRoot: path.join(dir, 'storage'),
      contributionBytes: 32 * 1024 * 1024,
    });

    // An interrupted save (WebDAV abort, cancelled import) must not publish an
    // empty file under the name the client was writing.
    const writer = await node.vfs.createWriter('/draft.txt');
    await writer.write(Buffer.from('half a sentence'));
    writer.abort();
    assert.equal(node.vfs.exists('/draft.txt'), false, 'an aborted upload leaves no ghost file');

    // Zero-byte files are still real files: Explorer creates them on "New".
    await node.vfs.writeFile('/empty.txt', Buffer.alloc(0));
    assert.equal(node.vfs.stat('/empty.txt').size, 0);

    // Aborting an overwrite keeps the previous version visible.
    await node.vfs.writeFile('/notes.txt', Buffer.from('original'));
    const overwrite = await node.vfs.createWriter('/notes.txt');
    await overwrite.write(Buffer.from('partial replacement'));
    overwrite.abort();
    assert.equal((await node.vfs.readFile('/notes.txt')).toString(), 'original');
  } finally {
    await node.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a conflict resolution cannot point one file at another file's content", async () => {
  const dir = await tempDir('resolve');
  const ada = generateDeviceIdentity();
  const log = new OperationLog(path.join(dir, 'ops.jsonl'), ada);
  await log.load();
  await log.append({
    t: 'group.create',
    name: 'Friends',
    founder: ada.deviceId,
    founderKey: ada.publicKey,
    founderName: 'Ada',
  });
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  await log.append({ t: 'node.create', nodeId: a, parentId: null, name: 'a.txt', kind: 'file' });
  await log.append({ t: 'node.create', nodeId: b, parentId: null, name: 'b.txt', kind: 'file' });
  const va = 'v'.repeat(32);
  const vb = 'w'.repeat(32);
  await log.append({
    t: 'file.version',
    nodeId: a,
    versionId: va,
    size: 1,
    contentHash: 'ha',
    chunks: [],
    parents: [],
  });
  await log.append({
    t: 'file.version',
    nodeId: b,
    versionId: vb,
    size: 2,
    contentHash: 'hb',
    chunks: [],
    parents: [],
  });
  await log.append({ t: 'file.resolve', nodeId: a, versionId: vb, discarded: [] });

  const state = materialize(log.all(), 'g1');
  assert.equal(state.nodes.get(a)?.currentVersionId, va, 'the foreign version must be ignored');
  assert.match(state.rejected.at(-1)!.reason, /different file/);
  await fs.rm(dir, { recursive: true, force: true });
});
