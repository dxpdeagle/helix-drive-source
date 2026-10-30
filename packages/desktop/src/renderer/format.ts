/** Formatting helpers local to the renderer (no Node/core runtime imports). */

export function bytesText(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n) || n < 0) return '-';
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / 1024 ** index;
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`.trim();
}

export function parseSizeText(input: string): number | null {
  const match = /^\s*([0-9]*\.?[0-9]+)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(input);
  if (!match) return null;
  const scale: Record<string, number> = {
    b: 1,
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4,
  };
  return Math.round(Number(match[1]) * (scale[(match[2] ?? 'gb').toLowerCase()] ?? 1));
}

export function dateText(ms: number | undefined): string {
  if (!ms) return '-';
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
  });
}

export function dateTimeText(ms: number | undefined): string {
  if (!ms) return '-';
  return `${dateText(ms)}, ${new Date(ms).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

export function relativeText(ms: number | undefined): string {
  if (!ms) return 'never';
  const diff = Date.now() - ms;
  if (diff < 45_000) return 'just now';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return dateText(ms);
}

export function shortId(id: string): string {
  return id.slice(0, 10) + '…';
}
