// Datalog — browser-side data logging, mirroring libretune-core's DataLogger
// (crates/libretune-core/src/datalog/).
//
// Model:
//   - LogEntry { tMs, values[] } — timestamp from start of logging (ms) plus
//     channel values in a fixed order (like LibreTune's LogEntry { timestamp,
//     values }).
//   - Ring buffer LIVE_TAIL (2048) kept in RAM for the live graph; the full
//     session is kept in a growable array so it can be exported as CSV.
//   - Channels are selected from the realtime OCH channels (by name).
//   - Export: CSV with header row (ms, name, ...), matching LibreTune's
//     format::write_csv convention.
//
// Deliberately simpler than desktop (honest scope): no .ltlog binary writer,
// no stream-to-disk, no sample-rate control beyond "push when realtime ticks".
// A 10-20 Hz push over 10 minutes is ~6-12k rows — fine in browser memory.

export interface LogEntry {
  tMs: number;
  values: number[]; // aligned to channels[]
}

export const LIVE_TAIL = 2048;

export class DataLogger {
  channels: string[];
  private tailInternal: LogEntry[] = [];
  private full: LogEntry[] = [];
  private startTimeMs = 0;
  private isRecording = false;
  private rowsWritten = 0;
  private malformed = 0;

  constructor(channels: string[]) {
    this.channels = channels;
  }

  get recording() {
    return this.isRecording;
  }
  get tail(): LogEntry[] {
    return this.tailInternal;
  }

  start(): void {
    this.isRecording = true;
    this.startTimeMs = performance.now();
    this.full = [];
    this.tailInternal = [];
    this.rowsWritten = 0;
    this.malformed = 0;
  }

  stop(): { rowsWritten: number; malformed: number } {
    this.isRecording = false;
    return { rowsWritten: this.rowsWritten, malformed: this.malformed };
  }

  /**
   * Accept one realtime sample. Values must match channels in order. Rows with
   * a mismatched column count are dropped and counted (torn read), never
   * written wrong — same policy as libretune-core's `malformed` counter.
   */
  push(values: number[]): void {
    if (!this.isRecording) return;
    if (values.length !== this.channels.length) {
      this.malformed++;
      return;
    }
    const tMs = Math.round(performance.now() - this.startTimeMs);
    const entry: LogEntry = { tMs, values: [...values] };
    this.full.push(entry);
    this.tailInternal.push(entry);
    if (this.tailInternal.length > LIVE_TAIL) this.tailInternal.shift();
    this.rowsWritten++;
  }

  /** Row count of the current/finished session. */
  get size(): number {
    return this.full.length;
  }

  /** CSV string: header + rows. Milliseconds first, then channels in order. */
  toCsv(): string {
    const header = ['t_ms', ...this.channels];
    const lines = this.full.map((e) =>
      [e.tMs, ...e.values.map((v) => (Number.isFinite(v) ? round(v) : ''))].join(',')
    );
    return [header.join(','), ...lines].join('\n');
  }
}

function round(v: number, dp = 6): string {
  if (!isFinite(v)) return '';
  if (Number.isInteger(v)) return String(v);
  let s = v.toFixed(dp);
  // strip trailing zeros (e.g. 41.500000 -> 41.5)
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return s;
}
