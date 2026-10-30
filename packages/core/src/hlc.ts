/**
 * Hybrid logical clock.
 *
 * Operations from different members are merged by comparing HLC stamps, so the
 * ordering stays consistent even when two PCs disagree about wall-clock time.
 * The physical component keeps timestamps meaningful to humans; the counter
 * breaks ties deterministically.
 */
export interface Hlc {
  /** Milliseconds since epoch, monotonically non-decreasing for this device. */
  wall: number;
  /** Tie-breaker within the same millisecond. */
  counter: number;
  /** Final tie-breaker so the order is total across devices. */
  device: string;
}

export function compareHlc(a: Hlc, b: Hlc): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  if (a.device === b.device) return 0;
  return a.device < b.device ? -1 : 1;
}

export function hlcToString(h: Hlc): string {
  return `${h.wall.toString(16).padStart(12, '0')}.${h.counter
    .toString(16)
    .padStart(4, '0')}.${h.device}`;
}

export class HlcClock {
  private wall = 0;
  private counter = 0;

  constructor(private readonly device: string, private readonly now: () => number = Date.now) {}

  /** Stamp a locally created operation. */
  tick(): Hlc {
    const physical = this.now();
    if (physical > this.wall) {
      this.wall = physical;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
    return { wall: this.wall, counter: this.counter, device: this.device };
  }

  /** Absorb a remote stamp so our future stamps sort after what we have seen. */
  observe(remote: Hlc): void {
    const physical = this.now();
    const maxWall = Math.max(this.wall, remote.wall, physical);
    if (maxWall === this.wall && maxWall === remote.wall) {
      this.counter = Math.max(this.counter, remote.counter) + 1;
    } else if (maxWall === this.wall) {
      this.counter += 1;
    } else if (maxWall === remote.wall) {
      this.counter = remote.counter + 1;
    } else {
      this.counter = 0;
    }
    this.wall = maxWall;
  }
}
