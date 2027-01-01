/**
 * Lightweight, zero-dependency seeded Property-Based Testing harness.
 * Produces deterministic, reproducible counterexamples with seed & trial index on failure.
 */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }

  /** Uniform float in [0, 1) using Mulberry32 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  float(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  bool(probTrue = 0.5): boolean {
    return this.next() < probTrue;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}

export function forAll<T>(
  options: { seed?: number; trials?: number },
  generate: (rng: SeededRng, trial: number) => T,
  check: (value: T, trial: number) => void
): void {
  const seed = options.seed ?? 20270101;
  const trials = options.trials ?? 50;
  const rng = new SeededRng(seed);

  for (let i = 0; i < trials; i++) {
    const sample = generate(rng, i);
    try {
      check(sample, i);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let serialized = "";
      try {
        serialized = JSON.stringify(sample);
      } catch {
        serialized = String(sample);
      }
      throw new Error(
        `Property failed on trial #${i + 1}/${trials} (seed=${seed})\nCounterexample: ${serialized}\nCause: ${msg}`
      );
    }
  }
}

export async function forAllAsync<T>(
  options: { seed?: number; trials?: number },
  generate: (rng: SeededRng, trial: number) => T,
  check: (value: T, trial: number) => Promise<void>
): Promise<void> {
  const seed = options.seed ?? 20270101;
  const trials = options.trials ?? 30;
  const rng = new SeededRng(seed);

  for (let i = 0; i < trials; i++) {
    const sample = generate(rng, i);
    try {
      await check(sample, i);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let serialized = "";
      try {
        serialized = JSON.stringify(sample);
      } catch {
        serialized = String(sample);
      }
      throw new Error(
        `Async property failed on trial #${i + 1}/${trials} (seed=${seed})\nCounterexample: ${serialized}\nCause: ${msg}`
      );
    }
  }
}
