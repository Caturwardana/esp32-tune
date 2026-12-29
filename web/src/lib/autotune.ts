// AutoTune — browser-side VE table auto-tuning, following libretune-core's
// algorithm (crates/libretune-core/src/autotune/mod.rs).
//
// Core correction: recommended = current * (measuredAFR / targetAFR).
//
// What is faithful to libretune-core (the parts that matter):
//   - Delay correlation: each sample is timestamped into a ring buffer; the
//     current AFR is attributed to the cell the engine occupied `delay` ms
//     ago (find_delayed_data_point), NOT the current cell. Strict mode drops
//     samples whose delayed match is missing (strict_lambda_match, bug #2).
//   - The VE a correction is ABOUT is the cell's own table value, not the
//     interpolated instantaneous VE (bug #14: blending then scaling
//     produced wrong-sign changes).
//   - Authority ramp: required-VE CMA per cell, ramped by confidence
//     (raw_required_cma stays un-clamped so authority doesn't bias the mean,
//     bug #5).
//   - normalise_to_afr (lambda < 2.0 scaled by 14.7) on BOTH measured and
//     target sides, so they can't drift apart.
//   - AFR rail 10.0-19.5 (rail readings carry no VE info) + fuel-cut skip.
//   - Delay model: fixed ms, RPM curve (800rpm->200ms, 6000->50ms), or
//     flow-scaled delay = floor + k/(rpm*load) anchored at low flow.
//
// Deliberately simpler than the desktop app (honest scope): single
// hit-weighting mode; tip-in/accel-enrich and custom-expression filters not
// ported.

export interface AutoTuneSettings {
  targetAfr: number;          // fixed AFR target fallback (used when no table)
  // --- lambda/AFR transport delay ---
  delayMode: 'fixed' | 'flow' | 'curve' | 'off';
  delayMs: number;            // fixed delay, or flow anchor at low-flow (ms)
  delayFloorMs: number;       // flow-scaled: high-flow asymptote (ms)
  strictDelayMatch: boolean;  // drop samples with no delayed-buffer match
  // --- authority / recommendation ---
  baseWeight: number;         // confidence ramp base (20.0 typical)
  minChange: number;          // 1.0 typical
  minSamples: number;         // cells with fewer samples are proposals only
  // --- filters ---
  rpmMin: number;             // only tune in this RPM range
  rpmMax: number;
  cltMin: number;             // coolant temp window (C)
  cltMax: number;
  maxRpmJump: number;         // transient rejection
  maxLoadJump: number;
  applyAuthorityMax: number;  // clamps an applied change to +/- this fraction
  useFuelCutChannel: string;  // 0 for none, else realtime channel name
}

export const DEFAULT_AUTOTUNE: AutoTuneSettings = {
  targetAfr: 14.7,
  delayMode: 'curve',
  delayMs: 0,
  delayFloorMs: 120,
  strictDelayMatch: true,
  baseWeight: 20.0,
  minChange: 1.0,
  minSamples: 5,
  rpmMin: 0,
  rpmMax: 8000,
  cltMin: 0,
  cltMax: 150,
  maxRpmJump: 1500,
  maxLoadJump: 40,
  applyAuthorityMax: 0.1, // 10% per sample-limited application
  useFuelCutChannel: '',
};

export interface AutotuneCell {
  x: number;
  y: number;
  currentValue: number;
  recommendedValue: number;
  hitCount: number;
  hitWeight: number;
  targetAfr: number;
  locked: boolean;
}

// Cell key helpers
export const cellKey = (y: number, x: number) => `${y},${x}`;

export const parseCellKey = (k: string): [number, number] => {
  const [y, x] = k.split(',').map((v) => parseInt(v, 10));
  return [y, x];
};

// --- Axis bin lookup: nearest index (speeduino bins are ascending) ---
export function nearestBinIndex(bins: number[], v: number): number {
  if (!bins.length) return 0;
  let lo = 0, hi = bins.length - 1;
  if (v <= bins[0]) return 0;
  if (v >= bins[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bins[mid] <= v) lo = mid; else hi = mid - 1;
  }
  return v - bins[lo] < bins[lo + 1] - v ? lo : lo + 1;
}

// Lambda vs AFR: below 2.0 a mixture reading is lambda, above it AFR.
export const LAMBDA_AFR_THRESHOLD = 2.0;
export const STOICH_AFR = 14.7;
export function normaliseToAfr(value: number): number {
  return value < LAMBDA_AFR_THRESHOLD ? value * STOICH_AFR : value;
}
// Wideband rail: outside this range the sensor is at a stop, not measuring
// mixture. Matches AFR_RAIL_LOW/HIGH in libretune-core.
export const AFR_RAIL_LOW = 10.0;
export const AFR_RAIL_HIGH = 19.5;

// --- delay model ---
export function rpmCurveDelayMs(rpm: number): number {
  const IDLE_RPM = 800, REDLINE_RPM = 6000, IDLE_DELAY = 200, REDLINE_DELAY = 50;
  const clamped = Math.max(IDLE_RPM, Math.min(REDLINE_RPM, rpm));
  const t = (clamped - IDLE_RPM) / (REDLINE_RPM - IDLE_RPM);
  return IDLE_DELAY - t * (IDLE_DELAY - REDLINE_DELAY);
}

export function flowDelayMs(rpm: number, load: number, anchorMs: number, floorMs: number): number {
  // delay = floor + k/(rpm*load), anchored so that delay at the anchor point
  // (800 rpm, 40 load) equals anchorMs. Solves k = (anchor - floor)*anchorFlow.
  const ANCHOR_RPM = 800, ANCHOR_LOAD = 40;
  const anchorFlow = ANCHOR_RPM * ANCHOR_LOAD;
  if (rpm <= 0 || load <= 0) return anchorMs;
  const flow = rpm * load;
  const k = Math.max(0, (anchorMs - floorMs)) * anchorFlow;
  return floorMs + (k / flow);
}

export interface BufferedSample {
  tMs: number;
  rpm: number;
  load: number;
  afr: number;
  clt: number;
  veCurr: number;   // instantaneous interpolated VE (only used as fallback)
  fuelCut: boolean;
}

// --- The tuner itself ---
export class AutoTuner {
  settings: AutoTuneSettings;
  // per-cell accumulators (CMA of raw required VE, un-clamped)
  private cells = new Map<string, {
    current: number; reqSum: number; reqCount: number; locked: boolean;
  }>();
  // timestamped ring buffer for delay correlation (AFR -> past conditions)
  private buffer: BufferedSample[] = [];
  private lastTMs = 0;
  private lastRpm = 0;
  private lastLoad = 0;
  private tick = 0;

  constructor(settings?: Partial<AutoTuneSettings>) {
    this.settings = { ...DEFAULT_AUTOTUNE, ...(settings || {}) };
  }

  reset() {
    this.cells.clear();
    this.buffer = [];
    this.lastTMs = 0;
    this.tick = 0;
  }

  lockCell(y: number, x: number, locked: boolean) {
    const k = cellKey(y, x);
    let c = this.cells.get(k);
    if (!c) {
      c = { current: 0, reqSum: 0, reqCount: 0, locked };
      this.cells.set(k, c);
    }
    c.locked = locked;
  }

  isCellLocked(y: number, x: number): boolean {
    return this.cells.get(cellKey(y, x))?.locked ?? false;
  }

  lockAll(yN: number, xN: number, locked: boolean) {
    for (let y = 0; y < yN; y++) for (let x = 0; x < xN; x++) {
      let c = this.cells.get(cellKey(y, x));
      if (!c) {
        c = { current: 0, reqSum: 0, reqCount: 0, locked };
        this.cells.set(cellKey(y, x), c);
      }
      c.locked = locked;
    }
  }

  private resolveDelayMs(rpm: number, load: number): number {
    const s = this.settings;
    switch (s.delayMode) {
      case 'off': return 0;
      case 'fixed': return Math.max(0, s.delayMs);
      case 'flow': return flowDelayMs(rpm, load, Math.max(0, s.delayMs || 200), s.delayFloorMs || 120);
      case 'curve':
      default: return rpmCurveDelayMs(rpm);
    }
  }

  /** Find the buffered sample closest to (now - delayMs), within a tolerance. */
  private findDelayed(nowMs: number, delayMs: number): BufferedSample | null {
    const target = nowMs - delayMs;
    if (!this.buffer.length) return null;
    // Upper bound on how far a matching sample may lie: half the mean gap plus
    // jitter, never tighter than 50 ms.
    const gaps: number[] = [];
    for (let i = 1; i < this.buffer.length; i++) {
      gaps.push(this.buffer[i].tMs - this.buffer[i - 1].tMs);
    }
    const meanGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
    const tolerance = Math.max(50, meanGap * 0.75);
    let best: BufferedSample | null = null;
    let bestDiff = Infinity;
    for (const p of this.buffer) {
      const d = Math.abs(p.tMs - target);
      if (d < bestDiff) { bestDiff = d; best = p; }
    }
    return bestDiff <= tolerance ? best : null;
  }

  private pruneBuffer(nowMs: number) {
    const maxAge = this.bufferAgeMs();
    const cutoff = nowMs - maxAge;
    while (this.buffer.length && this.buffer[0].tMs < cutoff) this.buffer.shift();
  }

  private bufferAgeMs(): number {
    // size the buffer to cover the largest delay in use + margin
    const s = this.settings;
    const maxDelay = s.delayMode === 'off' ? 0 : Math.max(s.delayMs || 200, s.delayFloorMs || 120);
    return Math.max(500, maxDelay + 500);
  }

  /**
   * Feed one realtime sample. Returns a recommendation (if any) for the cell
   * the engine occupied `delay` ms ago, or null when filtered/skipped.
   */
  sample(
    veGrid: number[][],
    xBins: number[], yBins: number[],
    rpm: number, load: number,
    afr: number, targetAfr: number,
    coolant: number,
    fuelCut: boolean,
    nowMs: number,
  ): AutotuneCell | null {
    const s = this.settings;
    // Filters
    if (rpm < s.rpmMin || rpm > s.rpmMax) return null;
    if (coolant < s.cltMin || coolant > s.cltMax) return null;
    const afrA = normaliseToAfr(afr);
    if (!isFinite(afrA) || afrA < AFR_RAIL_LOW || afrA > AFR_RAIL_HIGH) return null;
    if (fuelCut) return null;
    // transient: big rpm/load jump vs last accepted sample
    if (this.lastTMs !== 0) {
      if (Math.abs(this.lastRpm - rpm) > s.maxRpmJump) { this.lastTMs = nowMs; return null; }
      if (Math.abs(this.lastLoad - load) > s.maxLoadJump) { this.lastTMs = nowMs; return null; }
    }

    // Buffer this sample regardless (delay correlation reads history)
    this.buffer.push({ tMs: nowMs, rpm, load, afr: afrA, clt: coolant, veCurr: 0, fuelCut });
    this.pruneBuffer(nowMs);
    this.lastTMs = nowMs;
    this.lastRpm = rpm;
    this.lastLoad = load;

    // Resolve target AFR (normalised so lambda tables can't corrupt the ratio)
    const target = normaliseToAfr(targetAfr);
    if (target <= 0.1) return null;

    // Resolve delay and find the historical conditions the AFR belongs to.
    const delayMs = this.resolveDelayMs(rpm, load);
    const hist = delayMs > 0 ? this.findDelayed(nowMs, delayMs) : null;
    if (delayMs > 0 && !hist) {
      if (s.strictDelayMatch) {
        this.tick++;
        return null; // drop: no delayed match (strict default)
      }
      // non-strict fallback: use current sample
    }
    const h = hist || this.buffer[this.buffer.length - 1];
    const cellRpm = h.rpm;
    const cellLoad = h.load;

    const x = nearestBinIndex(xBins, cellRpm);
    const y = nearestBinIndex(yBins, cellLoad);
    if (x >= (veGrid[0]?.length || 0) || y >= veGrid.length) {
      this.tick++;
      return null;
    }

    // The VE this correction is about is the CELL's own table value (bug #14),
    // not the instantaneous interpolated VE — scaling a blend then writing a
    // corner produces wrong-sign changes.
    const current = veGrid[y][x] ?? 0;
    if (!(current > 0.1)) return null;

    if (this.isCellLocked(y, x)) { this.tick++; return null; }

    const required = current * (afrA / target); // core formula

    const key = cellKey(y, x);
    let c = this.cells.get(key);
    if (!c) {
      c = { current, reqSum: 0, reqCount: 0, locked: false };
      this.cells.set(key, c);
    }
    // CMA of raw required VE (un-clamped so the mean isn't biased)
    c.reqSum += required;
    c.reqCount += 1;
    const hitCount = c.reqCount;
    const rawRequired = c.reqSum / hitCount;

    // Confidence ramp (authority): a barely-visited cell proposes proportionally
    // less of the change it thinks it wants. Applied regardless of delay; the
    // delay only decides WHICH cell this correction is about.
    const authority = Math.min(1, hitCount / s.baseWeight);
    const delta = rawRequired - current;
    const clampedDelta = delta * authority;

    // min change threshold — don't twitch by a fraction of a point
    if (Math.abs(clampedDelta) < s.minChange) { this.tick++; return null; }

    this.tick++;
    return {
      x, y,
      currentValue: current,
      recommendedValue: current + clampedDelta,
      hitCount: Math.round(hitCount),
      hitWeight: 1,
      targetAfr: target,
      locked: false,
    };
  }

  /** Apply a recommendation into the grid (with authority clamp). */
  apply(rec: AutotuneCell, veGrid: number[][]): number[][] {
    const s = this.settings;
    const y = rec.y, x = rec.x;
    if (this.isCellLocked(y, x)) return veGrid;
    const current = veGrid[y][x] ?? 0;
    const delta = rec.recommendedValue - current;
    const clamped = Math.max(-s.applyAuthorityMax * current, Math.min(s.applyAuthorityMax * current, delta));
    const next = Math.max(0, current + clamped);
    veGrid[y][x] = next;
    const c = this.cells.get(cellKey(y, x));
    if (c) {
      c.current = next;
      // reset the accepted baseline so next recommendation is vs the new value
      c.reqSum = 0;
      c.reqCount = 0;
    }
    return veGrid;
  }

  getCellState(y: number, x: number) {
    return this.cells.get(cellKey(y, x));
  }

  get stats() {
    return { buffered: this.buffer.length, tick: this.tick };
  }
}
