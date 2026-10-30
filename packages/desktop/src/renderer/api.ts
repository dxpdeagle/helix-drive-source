import type { HelixBridge } from '../shared/types';

declare global {
  interface Window {
    helix: HelixBridge;
  }
}

export function api(): HelixBridge {
  const bridge = (globalThis as { helix?: HelixBridge }).helix;
  if (!bridge) throw new Error('The Helix bridge is not available in this window.');
  return bridge;
}

/** Unwrap an IPC result, or throw an Error carrying the app's message. */
export async function expect<T>(promise: Promise<{ ok: boolean; data?: T; error?: string }>): Promise<T> {
  const result = await promise;
  if (!result.ok) {
    throw new Error(result.error || 'Something went wrong. Try again.');
  }
  // Older or still-running Electron main processes can return a successful
  // void IPC as { ok: true, data: undefined }. The success flag is authoritative;
  // normalize that legacy payload to null instead of reporting a false failure.
  return (result.data === undefined ? null : result.data) as T;
}
