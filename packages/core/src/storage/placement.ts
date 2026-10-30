import { sha256 } from '../ids';
import type { DeviceId } from '../types';
import type { GroupState } from '../oplog/state';

/**
 * Where a chunk should live.
 *
 * Preference order is a rendezvous (highest random weight) hash, so every
 * member independently computes the same ranking for a given chunk without
 * any coordinator. Members who are paused, withdrawing, removed, or out of
 * approved space are filtered out first.
 */

export interface PlacementCandidate {
  deviceId: DeviceId;
  freeBytes: number;
  online: boolean;
  weight: number;
}

export interface PlacementPlan {
  hash: string;
  /** Devices that already confirmed they hold it. */
  holders: DeviceId[];
  /** Devices we should push it to, best first. */
  targets: DeviceId[];
  /** How many more copies the group's settings call for. */
  deficit: number;
  /** Copies that exist but are on PCs that are currently offline. */
  offlineHolders: DeviceId[];
}

export function rendezvousWeight(hash: string, deviceId: DeviceId): number {
  // Top 6 bytes of SHA-256 give a well-distributed, stable score.
  return sha256(`${hash}:${deviceId}`).readUIntBE(0, 6);
}

export function eligibleHosts(
  state: GroupState,
  onlineIds: Set<DeviceId>,
  chunkSize: number,
  reported: Map<DeviceId, number> = new Map(),
): PlacementCandidate[] {
  const out: PlacementCandidate[] = [];
  for (const member of state.members.values()) {
    if (member.removedAt) continue;
    if (member.contributionPaused || member.withdrawing) continue;
    const used = reported.get(member.deviceId) ?? member.storedBytes;
    const free = member.contributionBytes - used;
    if (free < chunkSize) continue;
    out.push({
      deviceId: member.deviceId,
      freeBytes: free,
      online: onlineIds.has(member.deviceId),
      weight: 0,
    });
  }
  return out;
}

export function planFor(
  state: GroupState,
  hash: string,
  chunkSize: number,
  onlineIds: Set<DeviceId>,
  reported?: Map<DeviceId, number>,
): PlacementPlan {
  const existing = state.placement.get(hash);
  const holders = (existing?.holders ?? []).filter((id) => !state.members.get(id)?.removedAt);
  const want = Math.max(1, state.settings.replicationFactor);

  const candidates = eligibleHosts(state, onlineIds, chunkSize, reported)
    .filter((c) => !holders.includes(c.deviceId))
    .map((c) => ({ ...c, weight: rendezvousWeight(hash, c.deviceId) }))
    // Online hosts first (a push can actually complete), then by the stable
    // rendezvous ranking, then by who has the most room left.
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.weight !== b.weight) return b.weight - a.weight;
      return b.freeBytes - a.freeBytes;
    });

  const deficit = Math.max(0, want - holders.length);
  return {
    hash,
    holders,
    targets: candidates.slice(0, deficit).map((c) => c.deviceId),
    deficit,
    offlineHolders: holders.filter((id) => !onlineIds.has(id)),
  };
}

/**
 * Chunks this PC should keep when it is draining its contribution, ordered so
 * the most fragile data (fewest remaining copies) is moved off first.
 */
export function drainOrder(
  state: GroupState,
  self: DeviceId,
  localHashes: string[],
): Array<{ hash: string; copiesElsewhere: number }> {
  return localHashes
    .map((hash) => {
      const holders = state.placement.get(hash)?.holders ?? [];
      return {
        hash,
        copiesElsewhere: holders.filter((h) => h !== self && !state.members.get(h)?.removedAt).length,
      };
    })
    .sort((a, b) => a.copiesElsewhere - b.copiesElsewhere);
}

/** Chunks that would become unreachable if `leaving` stopped contributing. */
export function atRiskIfRemoved(
  state: GroupState,
  leaving: DeviceId,
): { chunks: string[]; bytes: number } {
  const chunks: string[] = [];
  let bytes = 0;
  for (const placement of state.placement.values()) {
    const others = placement.holders.filter(
      (h) => h !== leaving && !state.members.get(h)?.removedAt,
    );
    if (placement.holders.includes(leaving) && others.length === 0) {
      chunks.push(placement.hash);
      bytes += placement.size;
    }
  }
  return { chunks, bytes };
}

/** Every chunk hash the live tree still needs, for garbage collection. */
export function referencedChunks(state: GroupState, keepTrash = true): Set<string> {
  const out = new Set<string>();
  const cutoff = Date.now() - state.settings.trashRetentionDays * 24 * 60 * 60 * 1000;
  for (const node of state.nodes.values()) {
    if (node.purgedAt) continue;
    if (node.deletedAt && (!keepTrash || node.deletedAt < cutoff)) continue;
    for (const versionId of state.versionsOfNode.get(node.id) ?? []) {
      const version = state.versions.get(versionId);
      if (!version) continue;
      for (const hash of version.chunks) out.add(hash);
    }
  }
  return out;
}

export interface ReplicationHealth {
  underReplicated: number;
  singleCopy: number;
  unreachable: number;
  totalChunks: number;
}

export function replicationHealth(
  state: GroupState,
  onlineIds: Set<DeviceId>,
): ReplicationHealth {
  const want = Math.max(1, state.settings.replicationFactor);
  let underReplicated = 0;
  let singleCopy = 0;
  let unreachable = 0;
  for (const placement of state.placement.values()) {
    const holders = placement.holders.filter((h) => !state.members.get(h)?.removedAt);
    if (holders.length < want) underReplicated += 1;
    if (holders.length === 1) singleCopy += 1;
    if (!holders.some((h) => onlineIds.has(h))) unreachable += 1;
  }
  return {
    underReplicated,
    singleCopy,
    unreachable,
    totalChunks: state.placement.size,
  };
}
