import { strict as assert } from 'node:assert';
import test from 'node:test';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

import { HelixNode, ProfileStore, FileVault } from '@helix/core';
import { WebdavServer } from '../server';
import { davUncPath, freeDriveLetters, selectFreeDriveLetter } from '../mount';

test('drive-letter selection excludes occupied letters and handles exhaustion', () => {
  const free = freeDriveLetters(['C:', 'D:', 'h:', 'Z:']);
  assert.equal(free.includes('D:'), false);
  assert.equal(free.includes('H:'), false);
  assert.equal(free.includes('Z:'), false);
  assert.equal(free.includes('C:'), false);
  assert.equal(selectFreeDriveLetter('H:', free), 'I:');
  assert.equal(selectFreeDriveLetter('C:', free), 'E:');
  assert.throws(() => selectFreeDriveLetter('H:', []), /No free Windows drive letters/);
});

interface Dav {
  server: WebdavServer;
  node: HelixNode;
  dir: string;
  request: (
    method: string,
    target: string,
    opts?: { body?: Buffer | string; headers?: Record<string, string> },
  ) => Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>;
}

async function bringUp(
  label: string,
  webdav: { mountName?: string; quota?: () => { usedBytes: number; availableBytes: number } } = {},
): Promise<Dav> {
  const dir = path.join(os.tmpdir(), `helix-dav-${label}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  const node = new HelixNode({
    dataDir: dir,
    profileStore: new ProfileStore(path.join(dir, 'profile.json')),
    vault: new FileVault(path.join(dir, 'vault.json'), 'test-passphrase'),
    appVersion: '0.0.0-test',
    deviceName: 'Test PC',
  });
  await node.start();
  await node.createGroup({
    groupName: 'Test Group',
    displayName: 'Tester',
    storageRoot: path.join(dir, 'storage'),
    contributionBytes: 64 * 1024 * 1024,
  });

  const server = new WebdavServer({ vfs: node.vfs, ...webdav });
  await server.start();

  const base = `/${server.token}`;
  const friendlyBase = new URL(server.url).pathname.replace(/\/+$/, '');
  const request: Dav['request'] = (method, target, opts = {}) =>
    new Promise((resolve, reject) => {
      const body = typeof opts.body === 'string' ? Buffer.from(opts.body) : opts.body;
      const req = http.request(
        {
          host: '127.0.0.1',
          port: server.port,
          method,
          path: target.startsWith('/' + server.token) || target.startsWith(friendlyBase)
            ? target
            : `${base}${target}`,
          headers: {
            ...(body ? { 'Content-Length': String(body.length) } : {}),
            ...(opts.headers ?? {}),
          },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c) => parts.push(c as Buffer));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(parts),
            }),
          );
        },
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  return { server, node, dir, request };
}

test('friendly mount path keeps the group label and reports logical quota', async () => {
  const dav = await bringUp('friendly-quota', {
    mountName: 'Friends & Family',
    quota: () => ({ usedBytes: 1234, availableBytes: 9876 }),
  });
  try {
    const mountPath = new URL(dav.server.url).pathname;
    assert.match(mountPath, /^\/Friends%20%26%20Family\/[^/]+\/$/);
    assert.match(davUncPath(dav.server.url), /DavWWWRoot\\Friends & Family\\[^\\]+$/);
    const response = await dav.request('PROPFIND', mountPath, { headers: { Depth: '0' } });
    const body = response.body.toString('utf8');
    assert.equal(response.status, 207);
    assert.match(body, /<D:quota-used-bytes>1234<\/D:quota-used-bytes>/);
    assert.match(body, /<D:quota-available-bytes>9876<\/D:quota-available-bytes>/);
    assert.match(body, /<D:href>\/Friends%20%26%20Family\/[^/]+\//);
    assert.match(body, /<D:displayname>Friends &amp; Family<\/D:displayname>/);
  } finally {
    await tearDown(dav);
  }
});

async function tearDown(dav: Dav): Promise<void> {
  await dav.server.stop();
  await dav.node.stop();
  await fs.rm(dav.dir, { recursive: true, force: true }).catch(() => undefined);
}

test('the bridge refuses requests without the capability token', async () => {
  const dav = await bringUp('token');
  try {
    const bad = await dav.request('PROPFIND', '/nope/', { headers: { Depth: '0' } });
    // Sent without the token prefix at all.
    const raw = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: dav.server.port, method: 'PROPFIND', path: '/' },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw, 404, 'PROPFIND at the DAV root must not expose the group without a token');
    assert.equal(bad.status, 404);

    const probe = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: dav.server.port, method: 'OPTIONS', path: '/' }, (res) =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers }),
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(probe.status, 200, 'WebClient root capability probes may be unauthenticated');
    assert.equal(probe.headers.dav, '1,2');
  } finally {
    await tearDown(dav);
  }
});

test('OPTIONS advertises the DAV class Windows needs', async () => {
  const dav = await bringUp('options');
  try {
    const res = await dav.request('OPTIONS', '/');
    assert.equal(res.status, 200);
    assert.equal(res.headers['dav'], '1,2');
    assert.equal(res.headers['ms-author-via'], 'DAV');
    assert.match(String(res.headers['allow']), /PROPFIND/);
    assert.match(String(res.headers['allow']), /LOCK/);
  } finally {
    await tearDown(dav);
  }
});

test('a full Explorer-style file lifecycle works over the bridge', async () => {
  const dav = await bringUp('lifecycle');
  try {
    // Create a folder, as Explorer's "New folder" does.
    assert.equal((await dav.request('MKCOL', '/Projects')).status, 201);
    assert.equal(
      (await dav.request('MKCOL', '/Projects')).status,
      405,
      'a folder that already exists must not be recreated',
    );
    assert.equal(
      (await dav.request('MKCOL', '/Nope/Deep')).status,
      409,
      'a missing parent folder must be reported',
    );

    // Save a file into it, as Notepad's "Save as" does.
    const content = Buffer.from('hello from the shared drive\n');
    const put = await dav.request('PUT', '/Projects/notes.txt', { body: content });
    assert.equal(put.status, 201);
    assert.ok(put.headers['etag'], 'a version identifier must come back');

    // Listing the folder must show it.
    const listing = await dav.request('PROPFIND', '/Projects', { headers: { Depth: '1' } });
    assert.equal(listing.status, 207);
    const xml = listing.body.toString('utf8');
    assert.match(xml, /<D:displayname>notes\.txt<\/D:displayname>/);
    assert.match(xml, new RegExp(`<D:getcontentlength>${content.length}</D:getcontentlength>`));
    assert.match(xml, /<D:href>.*\/Projects\/notes\.txt<\/D:href>/);

    const defaultDepth = await dav.request('PROPFIND', '/Projects');
    assert.equal(defaultDepth.status, 207);
    assert.match(defaultDepth.body.toString('utf8'), /<D:displayname>notes\.txt<\/D:displayname>/, 'missing Depth defaults to a one-level listing for WebClient');

    // Read it back whole.
    const get = await dav.request('GET', '/Projects/notes.txt');
    assert.equal(get.status, 200);
    assert.deepEqual(get.body, content);
    assert.equal(get.headers['accept-ranges'], 'bytes');

    // Overwrite, which must become a new version rather than a lost one.
    const second = Buffer.from('edited\n');
    assert.equal((await dav.request('PUT', '/Projects/notes.txt', { body: second })).status, 204);
    assert.deepEqual((await dav.request('GET', '/Projects/notes.txt')).body, second);
    assert.equal(dav.node.history(dav.node.vfs.stat('/Projects/notes.txt').nodeId).length, 2);

    // Rename, as F2 in Explorer does.
    const moved = await dav.request('MOVE', '/Projects/notes.txt', {
      headers: { Destination: `http://127.0.0.1:${dav.server.port}/${dav.server.token}/Projects/plan.txt` },
    });
    assert.equal(moved.status, 201);
    assert.equal((await dav.request('GET', '/Projects/notes.txt')).status, 404);
    assert.deepEqual((await dav.request('GET', '/Projects/plan.txt')).body, second);

    // Copy.
    const copied = await dav.request('COPY', '/Projects/plan.txt', {
      headers: { Destination: `/${dav.server.token}/Projects/plan-copy.txt` },
    });
    assert.equal(copied.status, 201);
    assert.deepEqual((await dav.request('GET', '/Projects/plan-copy.txt')).body, second);

    // Delete goes to the group trash, not to oblivion.
    assert.equal((await dav.request('DELETE', '/Projects/plan-copy.txt')).status, 204);
    assert.equal((await dav.request('GET', '/Projects/plan-copy.txt')).status, 404);
    assert.equal(dav.node.trash().length, 1, 'a deleted file is recoverable');
  } finally {
    await tearDown(dav);
  }
});

test('range requests work so large media can be streamed', async () => {
  const dav = await bringUp('range');
  try {
    // Bigger than one 4 MiB chunk, to prove the stream crosses chunk edges.
    const size = 5 * 1024 * 1024 + 1234;
    const payload = randomBytes(size);
    assert.equal((await dav.request('PUT', '/big.bin', { body: payload })).status, 201);

    const head = await dav.request('HEAD', '/big.bin');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(size));
    assert.equal(head.body.length, 0);

    const whole = await dav.request('GET', '/big.bin');
    assert.equal(whole.body.length, size);
    assert.ok(whole.body.equals(payload), 'a multi-chunk file must round-trip byte for byte');

    const middle = await dav.request('GET', '/big.bin', {
      headers: { Range: 'bytes=4194300-4194400' },
    });
    assert.equal(middle.status, 206);
    assert.equal(middle.headers['content-range'], `bytes 4194300-4194400/${size}`);
    assert.ok(middle.body.equals(payload.subarray(4194300, 4194401)), 'a range spanning a chunk boundary must be exact');

    const tail = await dav.request('GET', '/big.bin', { headers: { Range: 'bytes=-100' } });
    assert.equal(tail.status, 206);
    assert.ok(tail.body.equals(payload.subarray(size - 100)));

    const bad = await dav.request('GET', '/big.bin', { headers: { Range: 'bytes=99999999-' } });
    assert.equal(bad.status, 416);
  } finally {
    await tearDown(dav);
  }
});

test('locks are granted, enforced, released and never permanent', async () => {
  const dav = await bringUp('lock');
  try {
    await dav.request('PUT', '/doc.txt', { body: 'v1' });

    const lockBody = `<?xml version="1.0"?>
<D:lockinfo xmlns:D="DAV:">
  <D:lockscope><D:exclusive/></D:lockscope>
  <D:locktype><D:write/></D:locktype>
  <D:owner>Word on TESTPC</D:owner>
</D:lockinfo>`;
    const lock = await dav.request('LOCK', '/doc.txt', {
      body: lockBody,
      headers: { 'Content-Type': 'application/xml', Timeout: 'Second-120' },
    });
    assert.equal(lock.status, 200);
    const token = /<(opaquelocktoken:[^>]+)>/.exec(String(lock.headers['lock-token']))?.[1];
    assert.ok(token, 'a lock token must be issued');
    assert.match(lock.body.toString('utf8'), /Word on TESTPC/);

    // Another client without the token must be refused, not silently allowed.
    assert.equal((await dav.request('PUT', '/doc.txt', { body: 'stomp' })).status, 423);
    assert.equal((await dav.request('DELETE', '/doc.txt')).status, 423);

    // The holder can still write.
    const held = await dav.request('PUT', '/doc.txt', {
      body: 'v2',
      headers: { If: `(<${token}>)` },
    });
    assert.equal(held.status, 204);

    assert.equal(
      (await dav.request('UNLOCK', '/doc.txt', { headers: { 'Lock-Token': `<${token}>` } })).status,
      204,
    );
    assert.equal((await dav.request('PUT', '/doc.txt', { body: 'v3' })).status, 204);
    assert.deepEqual((await dav.request('GET', '/doc.txt')).body, Buffer.from('v3'));
  } finally {
    await tearDown(dav);
  }
});

test('Explorer bookkeeping files never reach the shared drive', async () => {
  const dav = await bringUp('junk');
  try {
    assert.equal((await dav.request('PROPFIND', '/desktop.ini', { headers: { Depth: '0' } })).status, 404);
    assert.equal((await dav.request('PUT', '/Thumbs.db', { body: 'junk' })).status, 201);
    assert.equal(dav.node.vfs.list('/').length, 0, 'the shared tree must stay clean');
  } finally {
    await tearDown(dav);
  }
});

test('path traversal in a request or a destination is refused', async () => {
  const dav = await bringUp('traversal');
  try {
    await dav.request('MKCOL', '/Safe');
    await dav.request('PUT', '/Safe/a.txt', { body: 'a' });

    const up = await dav.request('GET', `/${dav.server.token}/../../../Windows/win.ini`);
    assert.equal(up.status, 404);

    const escaped = await dav.request('MOVE', '/Safe/a.txt', {
      headers: { Destination: 'http://evil.example.com/x/a.txt' },
    });
    assert.equal(escaped.status, 502, 'a destination outside this mount cannot be satisfied');
  } finally {
    await tearDown(dav);
  }
});
