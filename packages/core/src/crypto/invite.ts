import { randomHex } from '../ids';
import { signObject, verifyObject, deviceIdFromPublicKey } from './identity';
import type { InviteToken, Role } from '../types';

/**
 * Invitations.
 *
 * An invite is a signed, self-contained token that carries everything a new
 * device needs to find the group and read its files: the group id, the content
 * key, bootstrap addresses, and the inviter's identity key.
 *
 * Because it carries the content key, an invite is as sensitive as the drive
 * itself. It is therefore short-lived, single-purpose, and must be delivered
 * over a channel the group already trusts. Presenting a valid invite only
 * creates a *pending* join request; an admin still has to approve it, and the
 * invite id is burned once used.
 */

export const INVITE_SCHEME = 'helix://invite/';
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CreateInviteParams {
  groupId: string;
  groupName: string;
  contentKey: string;
  inviter: string;
  inviterName: string;
  inviterKey: string;
  inviterPrivateKey: string;
  bootstrap: string[];
  rendezvous?: string;
  role?: Role;
  ttlMs?: number;
}

export function createInvite(params: CreateInviteParams): InviteToken {
  const unsigned: Omit<InviteToken, 'sig'> = {
    v: 1,
    groupId: params.groupId,
    groupName: params.groupName,
    contentKey: params.contentKey,
    inviteId: randomHex(12),
    inviter: params.inviter,
    inviterName: params.inviterName,
    inviterKey: params.inviterKey,
    bootstrap: params.bootstrap,
    rendezvous: params.rendezvous,
    expiresAt: Date.now() + (params.ttlMs ?? DEFAULT_TTL_MS),
    role: params.role ?? 'editor',
  };
  return { ...unsigned, sig: signObject(params.inviterPrivateKey, unsigned) };
}

export function encodeInvite(token: InviteToken): string {
  const json = Buffer.from(JSON.stringify(token), 'utf8');
  return `${INVITE_SCHEME}${json.toString('base64url')}`;
}

export function decodeInvite(text: string): InviteToken {
  const trimmed = text.trim();
  const payload = trimmed.startsWith(INVITE_SCHEME) ? trimmed.slice(INVITE_SCHEME.length) : trimmed;
  let token: InviteToken;
  try {
    token = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as InviteToken;
  } catch {
    throw new Error('That does not look like a Helix invite code.');
  }
  if (token.v !== 1) throw new Error(`Unsupported invite version ${token.v}.`);
  const { sig, ...unsigned } = token;
  if (deviceIdFromPublicKey(token.inviterKey) !== token.inviter) {
    throw new Error('Invite is malformed: the inviter id does not match their key.');
  }
  if (!verifyObject(token.inviterKey, unsigned, sig)) {
    throw new Error('Invite signature is not valid. Ask for a fresh invite.');
  }
  return token;
}

export function inviteExpired(token: InviteToken, now = Date.now()): boolean {
  return token.expiresAt < now;
}
