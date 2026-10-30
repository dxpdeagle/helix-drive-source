import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Content protection.
 *
 * Chunks are encrypted with AES-256-GCM before they are written to any PC,
 * including the contributor's own storage folder. The key is derived from the
 * group content key plus the chunk's plaintext hash, which means:
 *
 *  - A storage host cannot read a chunk it stores unless it is also a group
 *    member (members all hold the group content key - see LIMITATIONS.md).
 *  - Identical chunks encrypt to identical ciphertext inside one group, so
 *    duplicate data is stored once.
 *
 * It also means the scheme is deterministic, so it leaks "these two chunks are
 * equal" to anyone holding both. That is an accepted trade-off for dedupe and
 * is documented rather than hidden.
 */

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

export function generateContentKey(): string {
  return randomBytes(KEY_LEN).toString('base64');
}

function derive(groupKeyB64: string, info: string, salt: Buffer): Buffer {
  const key = Buffer.from(groupKeyB64, 'base64');
  return Buffer.from(hkdfSync('sha256', key, salt, Buffer.from(info, 'utf8'), KEY_LEN));
}

export function chunkKey(groupKeyB64: string, chunkHashHex: string): Buffer {
  return derive(groupKeyB64, 'helix-chunk-v1', Buffer.from(chunkHashHex, 'hex'));
}

/** Encrypt one chunk. Output layout: iv | ciphertext | tag. */
export function encryptChunk(groupKeyB64: string, chunkHashHex: string, plaintext: Buffer): Buffer {
  const key = chunkKey(groupKeyB64, chunkHashHex);
  // Deterministic IV is safe here only because the key is unique per plaintext
  // (it is derived from that plaintext's hash), so the key/IV pair never repeats
  // with different data.
  const iv = Buffer.from(chunkHashHex, 'hex').subarray(0, IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

export function decryptChunk(groupKeyB64: string, chunkHashHex: string, stored: Buffer): Buffer {
  if (stored.length < IV_LEN + TAG_LEN) throw new Error('chunk too short to be valid');
  const key = chunkKey(groupKeyB64, chunkHashHex);
  const iv = stored.subarray(0, IV_LEN);
  const tag = stored.subarray(stored.length - TAG_LEN);
  const body = stored.subarray(IV_LEN, stored.length - TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function encryptedChunkSize(plaintextSize: number): number {
  return plaintextSize + IV_LEN + TAG_LEN;
}

/**
 * Local secret-at-rest wrapper used for the keystore file when the operating
 * system keychain is unavailable. The app prefers Electron's safeStorage
 * (DPAPI on Windows) and falls back to this only when that is not usable.
 */
export function sealWithPassphrase(passphrase: string, plaintext: Buffer): Buffer {
  const salt = randomBytes(16);
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.from(passphrase, 'utf8'), salt, Buffer.from('helix-keystore-v1'), KEY_LEN),
  );
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([salt, iv, body, cipher.getAuthTag()]);
}

export function openWithPassphrase(passphrase: string, sealed: Buffer): Buffer {
  const salt = sealed.subarray(0, 16);
  const iv = sealed.subarray(16, 16 + IV_LEN);
  const tag = sealed.subarray(sealed.length - TAG_LEN);
  const body = sealed.subarray(16 + IV_LEN, sealed.length - TAG_LEN);
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.from(passphrase, 'utf8'), salt, Buffer.from('helix-keystore-v1'), KEY_LEN),
  );
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
