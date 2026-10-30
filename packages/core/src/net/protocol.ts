import type { HaveMap } from '../oplog/log';
import type { Operation } from '../oplog/ops';
import type { ChunkHash, DeviceId, Role } from '../types';

/**
 * Peer-to-peer wire protocol. Every message travels inside the authenticated,
 * encrypted channel, so there is no per-message signing here apart from the
 * operations themselves, which stay signed end to end.
 *
 * Requests carry a correlation id; responses echo it. Chunk payloads use the
 * channel's blob frame so bytes are never base64-inflated.
 */

export interface Envelope {
  /** Correlation id. Absent for one-way notifications. */
  rid?: string;
  m: WireMessage['m'];
  [key: string]: unknown;
}

export type WireMessage =
  // --- synchronisation ---
  | { m: 'sync.have'; have: HaveMap }
  | { m: 'sync.want'; have: HaveMap }
  | { m: 'sync.ops'; ops: Operation[]; more: boolean }
  // --- liveness and status ---
  | { m: 'ping'; t: number }
  | { m: 'pong'; t: number }
  | {
      m: 'status';
      storedBytes: number;
      contributionBytes: number;
      freeBytes: number;
      paused: boolean;
      pinnedCount: number;
      appVersion: string;
    }
  // --- content transfer ---
  | { m: 'chunk.get'; hash: ChunkHash; offset: number; length: number }
  | { m: 'chunk.data'; hash: ChunkHash; offset: number; total: number; eof: boolean }
  | { m: 'chunk.missing'; hash: ChunkHash }
  | { m: 'chunk.offer'; hash: ChunkHash; size: number }
  | { m: 'chunk.accept'; hash: ChunkHash; from: number }
  | { m: 'chunk.refuse'; hash: ChunkHash; reason: string; freeBytes: number }
  | { m: 'chunk.put'; hash: ChunkHash; offset: number; total: number; eof: boolean }
  | { m: 'chunk.stored'; hash: ChunkHash; size: number }
  | { m: 'chunk.error'; hash: ChunkHash; reason: string }
  | { m: 'chunk.query'; hashes: ChunkHash[] }
  | { m: 'chunk.held'; hashes: ChunkHash[] }
  // --- joining ---
  | { m: 'join.request'; invite: string; displayName: string; signingPublicKey: string }
  | { m: 'join.pending'; message: string }
  | { m: 'join.accepted'; role: Role; groupId: string }
  | { m: 'join.rejected'; reason: string }
  // --- peer gossip ---
  | { m: 'peers.share'; peers: Array<{ deviceId: DeviceId; addresses: string[] }> }
  | { m: 'error'; reason: string };

export const CHUNK_WINDOW = 512 * 1024;

export function isEnvelope(value: unknown): value is Envelope {
  return !!value && typeof value === 'object' && typeof (value as Envelope).m === 'string';
}
