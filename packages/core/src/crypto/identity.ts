import {
  generateKeyPairSync,
  sign,
  verify,
  createPublicKey,
  createPrivateKey,
  KeyObject,
} from 'node:crypto';
import { base32, sha256, canonicalJson } from '../ids';
import type { DeviceId } from '../types';

/**
 * A device's long-term signing identity. The private key never leaves the PC.
 * Everything a device asserts to the group (operations, handshakes, invites)
 * is signed with this key, so membership is "a set of known public keys"
 * rather than a password shared around.
 */
export interface DeviceIdentity {
  deviceId: DeviceId;
  publicKey: string; // base64 SPKI
  privateKey: string; // base64 PKCS8 - stored encrypted at rest by the app
}

export function generateDeviceIdentity(): DeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  return {
    deviceId: deviceIdFromPublicKey(pub.toString('base64')),
    publicKey: pub.toString('base64'),
    privateKey: priv.toString('base64'),
  };
}

export function deviceIdFromPublicKey(publicKeyB64: string): DeviceId {
  return base32(sha256(Buffer.from(publicKeyB64, 'base64')).subarray(0, 15));
}

export function importPublicKey(publicKeyB64: string): KeyObject {
  return createPublicKey({
    key: Buffer.from(publicKeyB64, 'base64'),
    format: 'der',
    type: 'spki',
  });
}

export function importPrivateKey(privateKeyB64: string): KeyObject {
  return createPrivateKey({
    key: Buffer.from(privateKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
}

export function signBytes(privateKeyB64: string, data: Buffer): string {
  return sign(null, data, importPrivateKey(privateKeyB64)).toString('base64');
}

export function verifyBytes(publicKeyB64: string, data: Buffer, signatureB64: string): boolean {
  try {
    return verify(null, data, importPublicKey(publicKeyB64), Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

export function signObject(privateKeyB64: string, value: unknown): string {
  return signBytes(privateKeyB64, Buffer.from(canonicalJson(value), 'utf8'));
}

export function verifyObject(publicKeyB64: string, value: unknown, signatureB64: string): boolean {
  return verifyBytes(publicKeyB64, Buffer.from(canonicalJson(value), 'utf8'), signatureB64);
}

/** Short, readable form of a device id for the UI. */
export function shortDeviceId(id: DeviceId): string {
  return `${id.slice(0, 4)}-${id.slice(4, 8)}`;
}
