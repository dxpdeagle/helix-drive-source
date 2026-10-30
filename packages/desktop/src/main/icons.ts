import * as fs from 'node:fs';
import * as path from 'node:path';

/** Load the provided transparent HELIX mark for native Windows surfaces. */
function readMark(): Buffer {
  const candidates = [
    path.resolve(__dirname, '../assets/helix-mark.png'),
    path.resolve(__dirname, '../../src/renderer/assets/helix-mark.png'),
  ];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) throw new Error('HELIX logo asset is missing from the desktop build.');
  return fs.readFileSync(file);
}

export function trayIconPng(_size = 32): Buffer { return readMark(); }
export function windowIconPng(_size = 128): Buffer { return readMark(); }

/** Multi-size .ico shown by Explorer for the mapped Helix drive letter. */
export function driveIconPath(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../assets/helix-drive.ico'),
    path.resolve(__dirname, '../../src/renderer/assets/helix-drive.ico'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}