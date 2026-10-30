import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { canonicalJson } from '../ids';
import { HlcClock, compareHlc } from '../hlc';
import { signObject, verifyObject } from '../crypto/identity';
import type { DeviceId } from '../types';
import { Operation, UnsignedOperation, OpPayload, opId } from './ops';

/**
 * Serialized byte budget for one sync message. Kept well below the channel's
 * 16 MiB frame limit so the JSON envelope, encryption tag and framing header
 * still fit.
 */
export const SYNC_BUDGET_BYTES = 4 * 1024 * 1024;

export function serializedSize(op: Operation): number {
  return Buffer.byteLength(JSON.stringify(op), 'utf8');
}

/**
 * Durable operation log.
 *
 * Stored as newline-delimited JSON. Each author's operations carry a gapless
 * sequence number, which makes synchronisation trivial: peers swap a map of
 * `author -> highest seq seen`, then ship whatever the other side is missing.
 * No vector clocks over individual operations, no merge conflicts in the log
 * itself - divergence is resolved when the log is replayed into a tree.
 */

export type HaveMap = Record<DeviceId, number>;

export interface AppendResult {
  accepted: Operation[];
  rejected: Array<{ op: Operation; reason: string }>;
}

export class OperationLog extends EventEmitter {
  /** author -> seq -> operation */
  private byAuthor = new Map<DeviceId, Map<number, Operation>>();
  private order: Operation[] = [];
  private orderDirty = false;
  private clock: HlcClock;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly identity: { deviceId: DeviceId; publicKey: string; privateKey: string },
  ) {
    super();
    this.clock = new HlcClock(identity.deviceId);
  }

  async load(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await fs.access(this.filePath);
    } catch {
      return;
    }
    const stream = createReadStream(this.filePath, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let damaged = 0;
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const op = JSON.parse(line) as Operation;
        this.index(op);
        this.clock.observe(op.hlc);
      } catch {
        damaged += 1;
      }
    }
    if (damaged > 0) {
      // A torn final line can happen if Windows was powered off mid-write.
      // Earlier operations are unaffected because the log is append-only.
      this.emit('warning', `${damaged} unreadable log line(s) were skipped`);
    }
    this.orderDirty = true;
  }

  /** Create, sign and persist a new operation authored by this device. */
  async append(payload: OpPayload): Promise<Operation> {
    const seq = this.nextSeq(this.identity.deviceId);
    const unsigned: UnsignedOperation = {
      id: opId(this.identity.deviceId, seq),
      author: this.identity.deviceId,
      seq,
      hlc: this.clock.tick(),
      payload,
    };
    const op: Operation = { ...unsigned, sig: signObject(this.identity.privateKey, unsigned) };
    this.index(op);
    await this.persist([op]);
    this.emit('appended', [op]);
    return op;
  }

  /**
   * Merge operations received from a peer.
   *
   * `keyFor` resolves an author's signing key. Operations whose signature does
   * not verify, or that would create a gap in the author's sequence, are
   * rejected and reported rather than silently dropped.
   */
  async merge(
    incoming: Operation[],
    keyFor: (author: DeviceId) => string | undefined,
  ): Promise<AppendResult> {
    const accepted: Operation[] = [];
    const rejected: AppendResult['rejected'] = [];

    // Apply in (author, seq) order so gap checks behave for batches.
    const sorted = [...incoming].sort((a, b) =>
      a.author === b.author ? a.seq - b.seq : a.author < b.author ? -1 : 1,
    );

    for (const op of sorted) {
      if (this.has(op.author, op.seq)) continue;
      const key = keyFor(op.author);
      if (!key) {
        rejected.push({ op, reason: 'author is not a known member' });
        continue;
      }
      if (!verifySignature(op, key)) {
        rejected.push({ op, reason: 'signature does not verify' });
        continue;
      }
      if (op.id !== opId(op.author, op.seq)) {
        rejected.push({ op, reason: 'operation id does not match author and sequence' });
        continue;
      }
      const expected = this.highestSeq(op.author) + 1;
      if (op.seq > expected) {
        rejected.push({ op, reason: `out of order: expected seq ${expected}, got ${op.seq}` });
        continue;
      }
      this.index(op);
      this.clock.observe(op.hlc);
      accepted.push(op);
    }

    if (accepted.length) {
      await this.persist(accepted);
      this.emit('merged', accepted);
    }
    return { accepted, rejected };
  }

  haveMap(): HaveMap {
    const out: HaveMap = {};
    for (const [author, ops] of this.byAuthor) out[author] = this.highestSeqOf(ops);
    return out;
  }

  /**
   * Operations the peer described by `theirs` has not seen yet, bounded by
   * both a count and a serialized byte budget. The secure channel rejects a
   * frame above 16 MiB, and a single file version can be tens of kilobytes,
   * so a count-only limit is not enough to keep a sync reply deliverable.
   */
  exportSince(
    theirs: HaveMap,
    limits: { maxOps?: number; maxBytes?: number } = {},
  ): { ops: Operation[]; more: boolean } {
    const maxOps = limits.maxOps ?? 2000;
    const maxBytes = limits.maxBytes ?? SYNC_BUDGET_BYTES;
    const out: Operation[] = [];
    let bytes = 0;
    let more = false;
    scan: for (const [author, ops] of this.byAuthor) {
      const from = (theirs[author] ?? 0) + 1;
      const top = this.highestSeqOf(ops);
      for (let seq = from; seq <= top; seq += 1) {
        const op = ops.get(seq);
        if (!op) continue;
        const size = serializedSize(op);
        if (out.length > 0 && (out.length >= maxOps || bytes + size > maxBytes)) {
          more = true;
          break scan;
        }
        out.push(op);
        bytes += size;
      }
    }
    return { ops: out, more };
  }

  /** Authors for whom the peer is ahead of us. */
  missingFrom(theirs: HaveMap): HaveMap {
    const gaps: HaveMap = {};
    for (const [author, top] of Object.entries(theirs)) {
      const mine = this.highestSeq(author);
      if (top > mine) gaps[author] = mine;
    }
    return gaps;
  }

  /** All operations in merge order (HLC, then author). */
  all(): Operation[] {
    if (this.orderDirty) {
      this.order = [];
      for (const ops of this.byAuthor.values()) for (const op of ops.values()) this.order.push(op);
      this.order.sort((a, b) => compareHlc(a.hlc, b.hlc));
      this.orderDirty = false;
    }
    return this.order;
  }

  get size(): number {
    let n = 0;
    for (const ops of this.byAuthor) n += ops[1].size;
    return n;
  }

  has(author: DeviceId, seq: number): boolean {
    return this.byAuthor.get(author)?.has(seq) ?? false;
  }

  highestSeq(author: DeviceId): number {
    const ops = this.byAuthor.get(author);
    return ops ? this.highestSeqOf(ops) : 0;
  }

  private highestSeqOf(ops: Map<number, Operation>): number {
    let top = 0;
    for (const seq of ops.keys()) if (seq > top) top = seq;
    return top;
  }

  private nextSeq(author: DeviceId): number {
    return this.highestSeq(author) + 1;
  }

  private index(op: Operation): void {
    let ops = this.byAuthor.get(op.author);
    if (!ops) {
      ops = new Map();
      this.byAuthor.set(op.author, ops);
    }
    ops.set(op.seq, op);
    this.orderDirty = true;
  }

  /** Appends are serialised so concurrent callers cannot interleave lines. */
  private persist(ops: Operation[]): Promise<void> {
    const text = ops.map((op) => JSON.stringify(op)).join('\n') + '\n';
    this.writeQueue = this.writeQueue
      .then(async () => {
        const handle = await fs.open(this.filePath, 'a');
        try {
          await handle.write(text, null, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
      })
      .catch((err) => {
        this.emit('error', err);
      });
    return this.writeQueue;
  }
}

export function verifySignature(op: Operation, publicKeyB64: string): boolean {
  const { sig, ...unsigned } = op;
  return verifyObject(publicKeyB64, unsigned, sig);
}

export function operationBytes(op: Operation): number {
  return Buffer.byteLength(canonicalJson(op), 'utf8');
}
