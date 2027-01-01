import { CandidateOption } from "./parser";

export interface SuppressionEntry {
  count: number;
  suppressed: boolean;
  updatedAt: number;
}

export interface AdaptiveMemoryData {
  /** EMA-weighted preference scores keyed by `${conceptKey}` */
  preferences: Record<string, number>;
  /** Tracks repeated Backspace reverts on auto-triggered raw patterns */
  suppressions: Record<string, SuppressionEntry>;
}

export const EMPTY_ADAPTIVE_MEMORY: AdaptiveMemoryData = {
  preferences: {},
  suppressions: {}
};

const DECAY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SUPPRESS_THRESHOLD = 2;

export class AdaptiveRanker {
  private data: AdaptiveMemoryData;
  private onChange?: (data: AdaptiveMemoryData) => void;

  constructor(initial?: AdaptiveMemoryData, onChange?: (data: AdaptiveMemoryData) => void) {
    this.data = {
      preferences: { ...(initial?.preferences ?? {}) },
      suppressions: { ...(initial?.suppressions ?? {}) }
    };
    this.onChange = onChange;
  }

  exportData(): AdaptiveMemoryData {
    return {
      preferences: { ...this.data.preferences },
      suppressions: { ...this.data.suppressions }
    };
  }

  /**
   * Ranks candidates by combining base order with learned user preference scores.
   */
  rankCandidates(candidates: CandidateOption[], enabled = true): CandidateOption[] {
    if (!enabled || candidates.length <= 1) return candidates;
    const scored = candidates.map((cand, baseIdx) => {
      let prefScore = 0;
      for (const key of cand.conceptKeys) {
        prefScore += this.data.preferences[key] ?? 0;
      }
      // Small tie-break favoring original base order when preference scores are equal
      return { cand, score: prefScore, baseIdx };
    });

    scored.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
      return a.baseIdx - b.baseIdx;
    });

    return scored.map((s) => s.cand);
  }

  /**
   * Records that the user explicitly selected a candidate via Alt+Space / click.
   */
  recordSelection(chosen: CandidateOption, allCandidates: CandidateOption[], enabled = true): void {
    if (!enabled) return;
    // Slightly decay competing candidate keys so switching habits converges quickly
    for (const cand of allCandidates) {
      if (cand.wrapped === chosen.wrapped) continue;
      for (const key of cand.conceptKeys) {
        const prev = this.data.preferences[key] ?? 0;
        if (prev > 0) {
          this.data.preferences[key] = Number((prev * 0.85).toFixed(4));
        }
      }
    }
    for (const key of chosen.conceptKeys) {
      const prev = this.data.preferences[key] ?? 0;
      this.data.preferences[key] = Number((prev * 0.9 + 1.0).toFixed(4));
    }
    this.emitChange();
  }

  /**
   * Records a Backspace revert on an auto-triggered raw pattern.
   * After SUPPRESS_THRESHOLD reverts, demotes the raw pattern to convertible-hint only.
   */
  recordRevert(raw: string, enabled = true, now = Date.now()): boolean {
    if (!enabled) return false;
    const key = raw.trim();
    if (!key) return false;
    const prev = this.data.suppressions[key];
    let effectiveCount = 0;
    if (prev) {
      const elapsed = Math.max(0, now - prev.updatedAt);
      // Only apply 30-day half-life decay across separate sessions (> 1 hour);
      // two reverts within the same session must reliably reach SUPPRESS_THRESHOLD.
      const decay = elapsed > 60 * 60 * 1000 ? Math.pow(0.5, elapsed / DECAY_HALF_LIFE_MS) : 1;
      effectiveCount = prev.count * decay;
    }
    const nextCount = Number((effectiveCount + 1).toFixed(3));
    const suppressed = nextCount >= SUPPRESS_THRESHOLD;
    this.data.suppressions[key] = {
      count: nextCount,
      suppressed,
      updatedAt: now
    };
    this.emitChange();
    return suppressed;
  }

  isSuppressed(raw: string, enabled = true): boolean {
    if (!enabled) return false;
    return this.data.suppressions[raw.trim()]?.suppressed === true;
  }

  listSuppressed(): string[] {
    return Object.entries(this.data.suppressions)
      .filter(([, entry]) => entry.suppressed)
      .map(([raw]) => raw)
      .sort();
  }

  unsuppress(raw: string): void {
    delete this.data.suppressions[raw.trim()];
    this.emitChange();
  }

  resetAll(): void {
    this.data = { preferences: {}, suppressions: {} };
    this.emitChange();
  }

  private emitChange(): void {
    this.onChange?.(this.exportData());
  }
}
