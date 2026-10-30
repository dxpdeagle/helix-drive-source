/**
 * Minimal, strict WebDAV class 2 server over the Helix drive.
 *
 * Why WebDAV: Windows already ships a filesystem client for it (the WebClient
 * service, "Web Folders"). Mapping a drive letter to a loopback WebDAV server
 * gives real File Explorer behaviour - browse, double-click to open in Word or
 * VS Code, drag and drop, save-as straight into the drive - without installing
 * a kernel filesystem driver such as WinFsp or Dokan. The trade-offs are
 * documented in LIMITATIONS.md; the important ones are a per-file size cap that
 * Windows imposes by default and the fact that Explorer is chattier than a
 * native driver.
 *
 * Scope of exposure: the listener binds to 127.0.0.1 only, and every request
 * path must begin with a random capability token minted at mount time. Nothing
 * outside the Helix drive is reachable through it - there is no mapping from a
 * request path to the host filesystem at all, only to the group's virtual tree.
 */

import * as http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Vfs, DriveEntry } from '@helix/core';
import {
  PermissionError,
  NotFoundError,
  ConflictError,
  LockedError,
  OutOfSpaceError,
} from '@helix/core';

export interface WebdavOptions {
  vfs: Vfs;
  /** Friendly path component used by Windows when displaying the mapped share. */
  mountName?: string;
  /** Logical group quota in user-visible (post-replication) bytes. */
  quota?: () => { usedBytes: number; availableBytes: number };
  /** Loopback port. 0 asks the OS for a free one. */
  port?: number;
  /**
   * Windows' WebDAV client, like most clients, cannot send a body with a
   * failing PUT. We therefore accept the write and report problems through the
   * app instead of failing silently.
   */
  onError?: (err: Error, context: string) => void;
  log?: (line: string) => void;
  /** Per-request diagnostics. Off unless the app turns on verbose logging. */
  trace?: (line: string) => void;
  /** Serve the drive at the URL root instead of under the capability token. */
  rootMode?: boolean;
}

const DAV_NS = 'DAV:';

interface LockRecord {
  token: string;
  path: string;
  depth: 'zero' | 'infinity';
  owner: string;
  expiresAt: number;
  timeoutSeconds: number;
}

export class WebdavServer {
  private server?: http.Server;
  private readonly locks = new Map<string, LockRecord>();
  private readonly vfs: Vfs;
  private readonly mountName: string;
  private readonly quota?: () => { usedBytes: number; availableBytes: number };
  private readonly onError: (err: Error, context: string) => void;
  private readonly log: (line: string) => void;
  private readonly trace?: (line: string) => void;
  /**
   * Explorer probes for, and then creates, a swarm of hidden junk files
   * (desktop.ini, thumbs.db, ~$ lock files from Office). Answering 404 fast
   * keeps the drive responsive and keeps the junk out of the shared tree.
   */
  private static readonly HIDDEN = /^(desktop\.ini|thumbs\.db|\.ds_store|autorun\.inf)$/i;

  readonly token = randomBytes(24).toString('base64url');
  private readonly rootMode: boolean;
  private requestedPort: number;

  constructor(opts: WebdavOptions) {
    this.vfs = opts.vfs;
    this.mountName = safeMountName(opts.mountName ?? 'Helix Drive');
    this.quota = opts.quota;
    this.requestedPort = opts.port ?? 0;
    this.onError = opts.onError ?? (() => undefined);
    this.log = opts.log ?? (() => undefined);
    this.trace = opts.trace;
    this.rootMode = opts.rootMode ?? false;
  }

  get port(): number {
    const address = this.server?.address() as AddressInfo | null;
    return address?.port ?? 0;
  }

  /** The URL to hand to `net use`. The token and friendly group name are in the path. */
  get url(): string {
    return this.rootMode
      ? `http://127.0.0.1:${this.port}/`
      : `http://127.0.0.1:${this.port}/${encodeURIComponent(this.mountName)}/${this.token}/`;
  }

  get running(): boolean {
    return Boolean(this.server?.listening);
  }

  async start(): Promise<string> {
    if (this.server) return this.url;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.onError(err as Error, `${req.method} ${req.url}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    // Explorer opens and abandons sockets constantly; a short header timeout
    // would surface as phantom disconnects in the shell.
    server.headersTimeout = 60_000;
    server.requestTimeout = 0;
    server.keepAliveTimeout = 30_000;

    await new Promise<void>((resolve, reject) => {
      const onListenError = (err: Error) => reject(err);
      server.once('error', onListenError);
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.off('error', onListenError);
        resolve();
      });
    });
    // Keep an error handler for the server's whole lifetime. Without one, a
    // socket error after listen becomes an unhandled EventEmitter 'error' and
    // takes the Electron main process down with it.
    server.on('error', (err) => this.onError(err, 'WebDAV server'));
    this.server = server;
    this.requestedPort = this.port;
    this.log(`WebDAV bridge listening on ${this.url}`);
    return this.url;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    // Do not hold app shutdown open on idle Explorer keep-alive sockets.
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.locks.clear();
  }

  // --- request routing --------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Windows' redirector is a strict, simple HTTP parser: a response without a
    // Content-Length is sent chunked by Node, and MiniRedir then waits for the
    // terminating chunk until its 60 s receive timeout, which makes the mapped
    // drive appear empty. Every body-less reply therefore gets an explicit
    // zero length; the handlers below override this when they do send a body.
    res.setHeader('Content-Length', '0');
    if (this.trace) {
      const started = Date.now();
      this.trace(
        `-> ${req.method} ${req.url ?? '/'} depth=${req.headers.depth ?? '-'} len=${req.headers['content-length'] ?? '-'}`,
      );
      res.once('finish', () =>
        this.trace?.(
          `${req.method} ${req.url ?? '/'} depth=${req.headers.depth ?? '-'} -> ${res.statusCode} in ${Date.now() - started}ms`,
        ),
      );
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const parsed = this.parsePath(req.url ?? '/');
    if (!parsed.ok) {
      // Windows probes the mapped DAV root with OPTIONS before it requests the
      // token-scoped collection. Advertise capabilities only; no paths or data
      // are disclosed until a request presents the mount token.
      if (method === 'OPTIONS' && (req.url ?? '/').split('?')[0] === '/') {
        return this.doOptions(res);
      }
      // Wrong or missing token: say nothing useful.
      res.writeHead(404);
      res.end();
      return;
    }
    const path = parsed.path;

    if (method === 'OPTIONS') return this.doOptions(res);
    if (method === 'PROPFIND') return this.doPropfind(req, res, path, parsed.raw);
    if (method === 'PROPPATCH') return this.doProppatch(req, res, path);
    if (method === 'HEAD') return this.doGet(req, res, path, true);
    if (method === 'GET') return this.doGet(req, res, path, false);
    if (method === 'PUT') return this.doPut(req, res, path);
    if (method === 'MKCOL') return this.doMkcol(req, res, path);
    if (method === 'DELETE') return this.doDelete(req, res, path);
    if (method === 'MOVE') return this.doMoveOrCopy(req, res, path, 'move');
    if (method === 'COPY') return this.doMoveOrCopy(req, res, path, 'copy');
    if (method === 'LOCK') return this.doLock(req, res, path);
    if (method === 'UNLOCK') return this.doUnlock(req, res, path);

    res.writeHead(405, { Allow: ALLOW });
    res.end();
  }

  private parsePath(rawUrl: string): { ok: boolean; path: string; raw: string } {
    const raw = rawUrl.split('?')[0] || '/';
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { ok: false, path: '/', raw };
    }
    const segments = decoded.split('/').filter((s) => s.length > 0);
    const namedTokenFirst = segments[0] === this.token && segments[1] === this.mountName;
    const friendlyMount = segments[0] === this.mountName && segments[1] === this.token;
    const tokenOnlyMount = segments[0] === this.token;
    const tokenless = this.rootMode && !namedTokenFirst && !friendlyMount && !tokenOnlyMount;
    if (!tokenless && !namedTokenFirst && !friendlyMount && !tokenOnlyMount) {
      return { ok: false, path: '/', raw };
    }
    // Reject any traversal attempt outright instead of normalising it away.
    const rest = tokenless
      ? segments
      : namedTokenFirst || friendlyMount
        ? segments.slice(2)
        : segments.slice(1);
    if (rest.some((s) => s === '.' || s === '..')) return { ok: false, path: '/', raw };
    return { ok: true, path: `/${rest.join('/')}`.replace(/\/+$/, '') || '/', raw };
  }

  private doOptions(res: http.ServerResponse): void {
    res.writeHead(200, {
      Allow: ALLOW,
      // Class 2 means we support locking, which Windows and Office expect.
      DAV: '1,2',
      'MS-Author-Via': 'DAV',
      'Content-Length': '0',
    });
    res.end();
  }

  // --- PROPFIND ---------------------------------------------------------

  private async doPropfind(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
    requestUri: string,
  ): Promise<void> {
    const depthHeader = String(req.headers.depth ?? '1').toLowerCase();
    const depth = depthHeader === '0' ? 0 : depthHeader === 'infinity' ? Infinity : 1;
    await drain(req);

    if (WebdavServer.HIDDEN.test(basename(path))) {
      res.writeHead(404);
      res.end();
      return;
    }

    let self: DriveEntry;
    try {
      self = this.vfs.stat(path);
    } catch (err) {
      return this.fail(res, err, `PROPFIND ${path}`);
    }

    // The href for the requested resource must be the request URI verbatim.
    // Windows' WebDAV redirector treats a response whose href differs from what
    // it asked for - even by a trailing slash - as being about some other
    // resource, and reports the drive as empty.
    const entries: Array<{ href: string; entry: DriveEntry }> = [
      { href: requestUri, entry: self },
    ];

    if (depth >= 1 && self.kind === 'dir') {
      const base = requestUri.endsWith('/') ? requestUri : `${requestUri}/`;
      for (const child of this.vfs.list(path)) {
        const href = `${base}${encodeURIComponent(child.name)}${child.kind === 'dir' ? '/' : ''}`;
        entries.push({ href, entry: child });
      }
      // Depth: infinity is advertised but answered as depth 1. Explorer only
      // uses it for recursive deletes, which we handle server-side anyway, and
      // walking a whole tree in one response would stall large drives.
    }

    const body = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="${DAV_NS}" xmlns:Z="urn:schemas-microsoft-com:">
${entries.map(({ href, entry }) => this.responseXml(href, entry)).join('\n')}
</D:multistatus>`;
    res.writeHead(207, {
      'Content-Type': 'text/xml; charset="utf-8"',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * One <D:response> block.
   *
   * Collections and files get deliberately different property sets. The Windows
   * redirector infers "is this a folder" from more than <D:resourcetype>: a
   * collection that also reports a content length and a content type is liable
   * to be treated as a file, after which the drive letter mounts but lists
   * nothing. Win32 attributes are included because the redirector asks for them
   * by name and prefers a real answer to a 404 propstat.
   */
  private responseXml(href: string, entry: DriveEntry): string {
    const isDir = entry.kind === 'dir';
    const lock = this.lockFor(entry.path);
    const modified = new Date(entry.modifiedAt).toUTCString();
    // The synthetic root node starts at 0. Reporting 1970 to Windows is legal
    // but some shell paths reject pre-1980 timestamps, so fall back sanely.
    const createdDate = new Date(entry.createdAt > 0 ? entry.createdAt : entry.modifiedAt || Date.now());
    const created = createdDate.toUTCString();
    const displayName = entry.path === '/' ? this.mountName : entry.name;
    const common = `        <D:displayname>${xml(displayName || this.mountName)}</D:displayname>
        <D:getlastmodified>${modified}</D:getlastmodified>
        <D:creationdate>${rfc3339(createdDate)}</D:creationdate>
        <D:supportedlock>
          <D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>
          <D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>
        </D:supportedlock>
        <D:lockdiscovery>${lock ? activeLockXml(lock, href) : ''}</D:lockdiscovery>
        <Z:Win32CreationTime>${created}</Z:Win32CreationTime>
        <Z:Win32LastModifiedTime>${modified}</Z:Win32LastModifiedTime>
        <Z:Win32FileAttributes>${isDir ? '00000010' : '00000020'}</Z:Win32FileAttributes>`;

    const quota = this.quota?.();
    const quotaProperties = quota
      ? `\n        <D:quota-used-bytes>${safeQuota(quota.usedBytes)}</D:quota-used-bytes>\n        <D:quota-available-bytes>${safeQuota(quota.availableBytes)}</D:quota-available-bytes>`
      : '';

    // iscollection is a Microsoft extension and lives in the Z: namespace.
    // Prefixing it with D: puts it in DAV:, where the redirector ignores it.
    const specific = isDir
      ? `        <D:resourcetype><D:collection/></D:resourcetype>
        <Z:iscollection>1</Z:iscollection>`
      : `        <D:resourcetype/>
        <Z:iscollection>0</Z:iscollection>
        <D:getcontentlength>${entry.size}</D:getcontentlength>
        <D:getcontenttype>${contentType(entry.name)}</D:getcontenttype>
        <D:getetag>"${etagOf(entry)}"</D:getetag>`;

    return `  <D:response>
    <D:href>${href}</D:href>
    <D:propstat>
      <D:prop>
${specific}
${common}
${quotaProperties}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
  }

  private href(path: string, isDir: boolean): string {
    const encoded = path
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => encodeURIComponent(s))
      .join('/');
    const base = this.rootMode
      ? `/${encoded}`
      : `/${encodeURIComponent(this.mountName)}/${this.token}${encoded ? `/${encoded}` : ''}`;
    return isDir && !base.endsWith('/') ? `${base}/` : base;
  }

  /**
   * Explorer issues PROPPATCH to stamp Win32 timestamps and attributes. We
   * accept it so saves from Office and Notepad succeed, but we do not store
   * those properties: the shared drive keeps its own authoritative times from
   * the operation log. Answering 403 here makes several Windows apps refuse to
   * save at all, which would be worse than quietly ignoring the metadata.
   */
  private async doProppatch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    await drain(req);
    if (!this.vfs.exists(path)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="${DAV_NS}">
  <D:response>
    <D:href>${this.href(path, false)}</D:href>
    <D:propstat>
      <D:prop/>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
    res.writeHead(207, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  // --- GET / HEAD -------------------------------------------------------

  private async doGet(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
    headOnly: boolean,
  ): Promise<void> {
    await drain(req);
    let entry: DriveEntry;
    try {
      entry = this.vfs.stat(path);
    } catch (err) {
      return this.fail(res, err, `GET ${path}`);
    }

    if (entry.kind === 'dir') {
      // A browser hitting the mount is a support question, not a feature.
      const body = 'This is a Helix shared drive. Open it from the Helix app or your mapped drive letter.';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(headOnly ? undefined : body);
      return;
    }

    if (entry.availability === 'unavailable') {
      // Honesty over optimism: every copy of this file is on a PC that is
      // currently offline, so we cannot serve it. 503 makes Explorer show a
      // real error rather than an empty or truncated file.
      const offline =
        'Every copy of this file is on a group member\'s PC that is currently offline.';
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(offline)),
        'Retry-After': '60',
      });
      res.end(headOnly ? undefined : offline);
      return;
    }

    const range = parseRange(req.headers.range, entry.size);
    if (range === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${entry.size}` });
      res.end();
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': contentType(entry.name),
      'Last-Modified': new Date(entry.modifiedAt).toUTCString(),
      ETag: `"${etagOf(entry)}"`,
      'Accept-Ranges': 'bytes',
    };

    if (range) {
      headers['Content-Length'] = String(range.end - range.start + 1);
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${entry.size}`;
      res.writeHead(206, headers);
    } else {
      headers['Content-Length'] = String(entry.size);
      res.writeHead(200, headers);
    }

    if (headOnly) {
      res.end();
      return;
    }

    // Streamed chunk by chunk: a 4 GB file never lands in memory, and a peer
    // that goes offline mid-read surfaces as a dropped response rather than
    // silently truncated data.
    const stream = this.vfs.createReadStream(path, range ?? undefined);
    stream.on('error', (err) => {
      this.onError(err, `GET ${path}`);
      res.destroy(err);
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  // --- PUT --------------------------------------------------------------

  private async doPut(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    const name = basename(path);
    if (WebdavServer.HIDDEN.test(name)) {
      // Swallow Explorer's bookkeeping files so they never reach the group.
      await drain(req);
      res.writeHead(201);
      res.end();
      return;
    }

    const lockError = this.checkLock(req, path);
    if (lockError) {
      await drain(req);
      res.writeHead(lockError);
      res.end();
      return;
    }

    const existed = this.vfs.exists(path);
    try {
      const writer = await this.vfs.createWriter(path, {
        clientMtime: parseDate(req.headers['x-oc-mtime'] ?? req.headers['last-modified']),
      });
      try {
        for await (const chunk of req) {
          await writer.write(chunk as Buffer);
        }
        await writer.commit();
        res.writeHead(existed ? 204 : 201, {
          ETag: `"${etagOf(this.vfs.stat(path))}"`,
          'Content-Length': '0',
        });
        res.end();
      } catch (err) {
        writer.abort();
        throw err;
      }
    } catch (err) {
      return this.fail(res, err, `PUT ${path}`);
    }
  }

  // --- MKCOL / DELETE ---------------------------------------------------

  private async doMkcol(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    const body = await readBody(req, 1024);
    if (body.length > 0) {
      // A request body on MKCOL means an extended MKCOL we do not implement.
      res.writeHead(415);
      res.end();
      return;
    }
    if (this.vfs.exists(path)) {
      // RFC 4918: the target already exists. Explorer relies on this to pick
      // the next free "New folder (2)" name.
      res.writeHead(405, { Allow: ALLOW });
      res.end();
      return;
    }
    try {
      await this.vfs.mkdir(path);
      res.writeHead(201, { 'Content-Length': '0' });
      res.end();
    } catch (err) {
      // A missing intermediate folder is a 409 for MKCOL, not a 404.
      if (err instanceof NotFoundError) {
        res.writeHead(409);
        res.end();
        return;
      }
      return this.fail(res, err, `MKCOL ${path}`);
    }
  }

  private async doDelete(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    await drain(req);
    if (path === '/') {
      res.writeHead(403);
      res.end();
      return;
    }
    const lockError = this.checkLock(req, path);
    if (lockError) {
      res.writeHead(lockError);
      res.end();
      return;
    }
    try {
      // Moves to the group trash, where it stays for the configured retention
      // period. Nothing is destroyed by an Explorer delete.
      await this.vfs.remove(path);
      this.releaseLocksUnder(path);
      res.writeHead(204, { 'Content-Length': '0' });
      res.end();
    } catch (err) {
      return this.fail(res, err, `DELETE ${path}`);
    }
  }

  // --- MOVE / COPY ------------------------------------------------------

  private async doMoveOrCopy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
    mode: 'move' | 'copy',
  ): Promise<void> {
    await drain(req);
    const destinationHeader = req.headers.destination;
    if (typeof destinationHeader !== 'string') {
      res.writeHead(400);
      res.end();
      return;
    }
    const destination = this.destinationPath(destinationHeader);
    if (!destination) {
      // The destination is outside this mount, so we cannot satisfy it.
      res.writeHead(502);
      res.end();
      return;
    }
    const overwrite = String(req.headers.overwrite ?? 'T').toUpperCase() !== 'F';
    const lockError = this.checkLock(req, path) || this.checkLock(req, destination);
    if (lockError) {
      res.writeHead(lockError);
      res.end();
      return;
    }

    try {
      const existed = this.vfs.exists(destination);
      if (existed && !overwrite) {
        res.writeHead(412);
        res.end();
        return;
      }
      if (mode === 'move') {
        await this.vfs.rename(path, destination, overwrite);
        this.relocateLocks(path, destination);
      } else {
        await this.vfs.copy(path, destination, overwrite);
      }
      res.writeHead(existed ? 204 : 201, { 'Content-Length': '0' });
      res.end();
    } catch (err) {
      return this.fail(res, err, `${mode.toUpperCase()} ${path} -> ${destination}`);
    }
  }

  private destinationPath(header: string): string | null {
    let raw = header;
    if (/^https?:\/\//i.test(raw)) {
      try {
        const url = new URL(raw);
        if (url.hostname !== '127.0.0.1' && url.hostname.toLowerCase() !== 'localhost') return null;
        raw = url.pathname;
      } catch {
        return null;
      }
    }
    const parsed = this.parsePath(raw);
    return parsed.ok ? parsed.path : null;
  }

  // --- LOCK / UNLOCK ----------------------------------------------------

  /**
   * Locks exist because Word, Excel and other Windows apps refuse to open a
   * document on a DAV share that does not support them. They are advisory and
   * local to this PC's mount: the shared-drive lock that other members see is
   * the one taken through the Helix app. Every lock has a timeout and is
   * dropped on expiry, so a crash or a yanked network cable cannot leave a file
   * locked forever.
   */
  private async doLock(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    const body = (await readBody(req, 64 * 1024)).toString('utf8');
    const ifToken = extractToken(req.headers.if);
    const timeoutSeconds = parseTimeout(req.headers.timeout);

    this.expireLocks();
    const existing = this.lockFor(path);

    // A LOCK with no body is a refresh.
    if (!body.trim()) {
      if (!existing || (ifToken && ifToken !== existing.token)) {
        res.writeHead(412);
        res.end();
        return;
      }
      existing.expiresAt = Date.now() + timeoutSeconds * 1000;
      existing.timeoutSeconds = timeoutSeconds;
      return this.respondLock(res, existing, 200);
    }

    if (existing && existing.token !== ifToken) {
      res.writeHead(423);
      res.end();
      return;
    }

    // Windows locks a file it is about to create, so a missing target is
    // normal: make an empty placeholder (a "null lock" in DAV terms).
    let created = false;
    if (!this.vfs.exists(path)) {
      try {
        await this.vfs.writeFile(path, Buffer.alloc(0));
        created = true;
      } catch (err) {
        return this.fail(res, err, `LOCK ${path}`);
      }
    }

    const record: LockRecord = {
      token: `opaquelocktoken:${randomBytes(16).toString('hex')}`,
      path,
      depth: String(req.headers.depth ?? '0') === 'infinity' ? 'infinity' : 'zero',
      owner: extractOwner(body) ?? 'unknown',
      expiresAt: Date.now() + timeoutSeconds * 1000,
      timeoutSeconds,
    };
    this.locks.set(key(path), record);
    return this.respondLock(res, record, created ? 201 : 200);
  }

  private respondLock(res: http.ServerResponse, lock: LockRecord, status: number): void {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="${DAV_NS}">
  <D:lockdiscovery>${activeLockXml(lock, this.href(lock.path, false))}</D:lockdiscovery>
</D:prop>`;
    res.writeHead(status, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Lock-Token': `<${lock.token}>`,
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  private async doUnlock(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    await drain(req);
    const token = extractToken(req.headers['lock-token']);
    const existing = this.lockFor(path);
    if (!existing || (token && token !== existing.token)) {
      res.writeHead(409);
      res.end();
      return;
    }
    this.locks.delete(key(path));
    res.writeHead(204, { 'Content-Length': '0' });
    res.end();
  }

  private lockFor(path: string): LockRecord | undefined {
    this.expireLocks();
    const direct = this.locks.get(key(path));
    if (direct) return direct;
    for (const lock of this.locks.values()) {
      if (lock.depth === 'infinity' && isUnder(path, lock.path)) return lock;
    }
    return undefined;
  }

  /** Returns an HTTP status if the request is blocked by a lock it does not hold. */
  private checkLock(req: http.IncomingMessage, path: string): number | null {
    const lock = this.lockFor(path);
    if (!lock) return null;
    const provided = extractToken(req.headers.if);
    return provided === lock.token ? null : 423;
  }

  private expireLocks(): void {
    const now = Date.now();
    for (const [k, lock] of this.locks) {
      if (lock.expiresAt <= now) this.locks.delete(k);
    }
  }

  private releaseLocksUnder(path: string): void {
    for (const [k, lock] of this.locks) {
      if (lock.path === path || isUnder(lock.path, path)) this.locks.delete(k);
    }
  }

  private relocateLocks(from: string, to: string): void {
    for (const [k, lock] of this.locks) {
      if (lock.path !== from && !isUnder(lock.path, from)) continue;
      this.locks.delete(k);
      const moved = lock.path === from ? to : to + lock.path.slice(from.length);
      this.locks.set(key(moved), { ...lock, path: moved });
    }
  }

  // --- errors -----------------------------------------------------------

  private fail(res: http.ServerResponse, err: unknown, context: string): void {
    const status = statusFor(err);
    if (status >= 500) this.onError(err as Error, context);
    const message = err instanceof Error ? err.message : String(err);
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(message)),
      // Explorer ignores the body, but the Helix app surfaces it.
      'X-Helix-Reason': message.replace(/[^\x20-\x7e]/g, ' ').slice(0, 200),
    });
    res.end(message);
  }
}

const ALLOW =
  'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK';

function statusFor(err: unknown): number {
  if (err instanceof PermissionError) return 403;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof LockedError) return 423;
  if (err instanceof OutOfSpaceError) return 507;
  return 500;
}

/**
 * Identifies an exact byte-for-byte state of a file. Explorer and Office use it
 * to notice that someone else replaced the file while they held it open.
 */
function etagOf(entry: DriveEntry): string {
  return `${entry.nodeId}-${entry.modifiedAt}-${entry.size}`;
}

function key(path: string): string {
  return path.toLowerCase();
}

function isUnder(candidate: string, ancestor: string): boolean {
  const a = ancestor === '/' ? '/' : `${ancestor}/`;
  return candidate.toLowerCase().startsWith(a.toLowerCase());
}

function basename(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** RFC 3339 without fractional seconds, which is what DAV clients expect. */
function rfc3339(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeMountName(value: string): string {
  const clean = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  return (clean || 'Helix Drive').slice(0, 80);
}

function safeQuota(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function activeLockXml(lock: LockRecord, href: string): string {
  return `<D:activelock>
          <D:locktype><D:write/></D:locktype>
          <D:lockscope><D:exclusive/></D:lockscope>
          <D:depth>${lock.depth === 'infinity' ? 'infinity' : '0'}</D:depth>
          <D:owner>${xml(lock.owner)}</D:owner>
          <D:timeout>Second-${Math.max(1, Math.round((lock.expiresAt - Date.now()) / 1000))}</D:timeout>
          <D:locktoken><D:href>${lock.token}</D:href></D:locktoken>
          <D:lockroot><D:href>${href}</D:href></D:lockroot>
        </D:activelock>`;
}

function extractToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const match = /<(opaquelocktoken:[^>]+)>/i.exec(raw) ?? /<(urn:uuid:[^>]+)>/i.exec(raw);
  return match ? match[1] : null;
}

function extractOwner(body: string): string | null {
  const match = /<(?:\w+:)?owner>([\s\S]*?)<\/(?:\w+:)?owner>/i.exec(body);
  if (!match) return null;
  return match[1].replace(/<[^>]*>/g, '').trim().slice(0, 120) || null;
}

function parseTimeout(header: string | string[] | undefined): number {
  const raw = Array.isArray(header) ? header[0] : header;
  // Cap at 10 minutes: an abandoned mount must not hold a file hostage.
  const max = 600;
  if (!raw) return 180;
  const match = /Second-(\d+)/i.exec(raw);
  if (!match) return max;
  return Math.min(max, Math.max(10, Number(match[1])));
}

function parseDate(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseRange(
  header: string | string[] | undefined,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw.trim());
  if (!match) return 'invalid';
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return 'invalid';
  if (size === 0) return null;

  let start: number;
  let end: number;
  if (!startRaw) {
    const suffix = Number(endRaw);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Math.min(Number(endRaw), size - 1) : size - 1;
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

async function drain(req: http.IncomingMessage): Promise<void> {
  if (req.readableEnded) return;
  req.resume();
  await new Promise<void>((resolve) => {
    req.once('end', resolve);
    req.once('close', resolve);
    req.once('error', resolve);
  });
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > limit) throw new Error('request body too large');
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

const TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  json: 'application/json',
  xml: 'application/xml',
  csv: 'text/csv',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function contentType(name: string): string {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return TYPES[ext] ?? 'application/octet-stream';
}
