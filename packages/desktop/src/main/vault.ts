import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { safeStorage } from 'electron';
import type { SecretVault } from '@helix/core';
import { FileVault } from '@helix/core';

/**
 * The SecretVault implementation for the desktop app.
 *
 * Helix is a peer-to-peer app: every PC holds an Ed25519 signing key for the
 * member and the group's symmetric content key, so whoever holds them can
 * impersonate the member and read the drive. Electron gives access to the
 * Windows DPAPI through `safeStorage`, which OpenSSL-style removes the
 * burden of key management: the encrypted blob can only be opened by the same
 * Windows user on the same machine, which is the boundary we need.
 *
 * If DPAPI is unavailable (some Linux builds, certain server SKUs), we fall
 * back to the core package's clearly-weaker FileVault and say so in the UI
 * rather than pretending the keys are protected.
 */

export class DesktopVault implements SecretVault {
  private readonly fallback: FileVault;
  private ok: boolean;

  constructor(readonly file: string) {
    this.fallback = new FileVault(`${file}.plain`);
    try {
      this.ok = safeStorage.isEncryptionAvailable();
    } catch {
      this.ok = false;
    }
  }

  get description(): string {
    if (this.ok) {
      return 'Private keys are protected with Windows DPAPI: only this Windows user on this PC can read them.';
    }
    return (
      'Your Windows could not provide DPAPI, so the private keys are stored with a local passphrase ' +
      'instead. They are protected by file permissions only, which is weaker.'
    );
  }

  async load(): Promise<Record<string, string>> {
    if (this.ok) {
      let sealed: Buffer;
      try {
        sealed = await fs.readFile(this.file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return this.fallback.load();
        throw err;
      }
      if (sealed.subarray(0, 8).toString('binary') !== 'DPAPIHEX') throw new Error(`The Helix key vault at ${this.file} has an invalid header. It was preserved.`);
      try { return JSON.parse(safeStorage.decryptString(sealed.subarray(8))) as Record<string, string>; }
      catch { throw new Error(`The Helix key vault at ${this.file} cannot be decrypted. It was preserved; no replacement keys were generated.`); }
    }
    return this.fallback.load();
  }

  async save(secrets: Record<string, string>): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    if (this.ok) {
      const sealed = safeStorage.encryptString(JSON.stringify(secrets));
      const blob = Buffer.concat([Buffer.from('DPAPIHEX', 'binary'), sealed]);
      const temp = `${this.file}.tmp`;
      await fs.writeFile(temp, blob, { mode: 0o600 });
      await fs.rename(temp, this.file);
      return;
    }
    await this.fallback.save(secrets);
  }
}
