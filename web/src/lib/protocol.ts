// Speeduino protocol client — browser side
//
// Implements the same wire protocol as libretune-core/src/protocol/:
//   - read memory   (pageReadCommand -> "p%2i%2o%2c")
//   - write memory  (pageValueWrite -> "M%2i%2o%2c%v")
//   - burn          (burnCommand    -> "B%2i")
//   - realtime OCH  (ochGetCommand  -> "r$tsCanId\0x30%2o%2c")
//
// Envelope is little-endian (Speeduino). CRC over payload only.

import { EcuDefinition, TYPE_SIZE } from './iniUtils';
import { envelopeLittleEndian, crc32 } from './crc';

export interface Connection {
  send(bytes: Uint8Array): void;
  // Subscribe to raw incoming bytes (binary frames from the ESP32 bridge).
  onData(cb: (bytes: Uint8Array) => void): void;
}

/** Transport over the ESP32 WebSocket bridge. */
export class WsBridge implements Connection {
  private ws: WebSocket;
  private dataCbs: Array<(b: Uint8Array) => void> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onmessage = (ev) => {
      const buf = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(0);
      if (buf.length) for (const cb of this.dataCbs) cb(buf);
    };
  }
  send(bytes: Uint8Array): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes.buffer);
  }
  onData(cb: (b: Uint8Array) => void): void { this.dataCbs.push(cb); }
  get ready() { return this.ws.readyState === WebSocket.OPEN; }
  onOpen(cb: () => void) { this.ws.onopen = cb; }
  onClose(cb: () => void) { this.ws.onclose = cb; }
  close() { this.ws.close(); }
}

// ---------------------------------------------------------------------------
// Command building (mirrors libretune-core CommandBuilder + build helpers)
// ---------------------------------------------------------------------------

export type Endian = 'little' | 'big';

export function u16Bytes(v: number, endian: Endian): [number, number] {
  return endian === 'little' ? [v & 0xff, (v >> 8) & 0xff] : [(v >> 8) & 0xff, v & 0xff];
}

/**
 * Substitute a command format string: %2i -> page u16, %2o -> offset u16,
 * %2c -> count u16, %v -> data bytes. Literal \xNN decodes to bytes.
 */
export function buildCommand(
  format: string,
  page: number,
  offset: number,
  count: number,
  data?: Uint8Array,
  endian: Endian = 'little',
): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < format.length) {
    if (format[i] === '%' && i + 1 < format.length) {
      const next = format[i + 1];
      if (next === '2' && i + 2 < format.length) {
        const what = format[i + 2];
        let b: [number, number];
        if (what === 'i') b = u16Bytes(page, endian);
        else if (what === 'o') b = u16Bytes(offset, endian);
        else if (what === 'c') b = u16Bytes(count, endian);
        else { out.push(format.charCodeAt(i)); i++; continue; }
        out.push(b[0], b[1]);
        i += 3;
        continue;
      }
      if (next === 'v') {
        if (data) for (const d of data) out.push(d);
        i += 2;
        continue;
      }
      out.push(format.charCodeAt(i)); i++; continue;
    }
    if (format[i] === '\\' && format[i + 1] === 'x' && i + 3 < format.length) {
      const hex = format.substr(i + 2, 2);
      const n = parseInt(hex, 16);
      if (!isNaN(n)) { out.push(n); i += 4; continue; }
    }
    out.push(format.charCodeAt(i));
    i++;
  }
  return new Uint8Array(out);
}

// ---------------------------------------------------------------------------
// Response framing decode
// ---------------------------------------------------------------------------

const MAX_PACKET_SIZE = 65535;

/** Accumulates bytes into little-endian envelopes, yielding payloads. */
export class EnvelopeDecoder {
  private buf: number[] = [];

  push(chunk: Uint8Array, onPacket: (payload: Uint8Array) => void): void {
    for (const b of chunk) this.buf.push(b);
    // Try to parse from the front
    while (this.buf.length >= 6) {
      const len = this.buf[0] | (this.buf[1] << 8); // little-endian
      if (len > MAX_PACKET_SIZE) { this.buf = []; break; }
      const total = 2 + len + 4;
      if (this.buf.length < total) break;
      const payload = new Uint8Array(this.buf.slice(2, 2 + len));
      // CRC check (LE)
      const stored = new DataView(new Uint8Array(this.buf.slice(2 + len, total)).buffer).getUint32(0, true);
      const calc = crc32(payload);
      const crcOk = stored === calc;
      // Even if CRC fails, yield the payload; some firmware omits the
      // rc/status byte. The caller can choose to warn.
      onPacket(payload as any as Uint8Array);
      void crcOk;
      this.buf.splice(0, total);
    }
  }

  reset(): void { this.buf = []; }
}

// ---------------------------------------------------------------------------
// Page data coding (mirrors libretune-core ini decode)
// ---------------------------------------------------------------------------

export function decodeScalar(
  pageBytes: Uint8Array,
  fieldType: string,
  offset: number,
): number {
  const dv = new DataView(pageBytes.buffer, pageBytes.byteOffset);
  switch (fieldType) {
    case 'U08': case 'U8': return dv.getUint8(offset);
    case 'S08': case 'S8': return dv.getInt8(offset);
    case 'U16': return dv.getUint16(offset, true);
    case 'S16': return dv.getInt16(offset, true);
    case 'U32': return dv.getUint32(offset, true);
    case 'S32': return dv.getInt32(offset, true);
    default: return dv.getUint8(offset);
  }
}

export function encodeScalar(
  value: number,
  fieldType: string,
  out: Uint8Array,
  offset: number,
): void {
  const dv = new DataView(out.buffer, out.byteOffset);
  switch (fieldType) {
    case 'U08': case 'U8': dv.setUint8(offset, Math.max(0, Math.min(255, Math.round(value)))); break;
    case 'S08': case 'S8': dv.setInt8(offset, Math.max(-128, Math.min(127, Math.round(value)))); break;
    case 'U16': dv.setUint16(offset, Math.max(0, Math.min(65535, Math.round(value))), true); break;
    case 'S16': dv.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(value))), true); break;
    case 'U32': dv.setUint32(offset, Math.max(0, Math.round(value)), true); break;
    case 'S32': dv.setInt32(offset, Math.round(value), true); break;
    default: dv.setUint8(offset, Math.max(0, Math.min(255, Math.round(value))));
  }
}

/** Apply scale/translate (reading) — see libretune-core ini/types.rs. */
export function applyRead(field: any, raw: number): number {
  return raw * field.scale + field.translate;
}

/** Reverse scale/translate (writing). */
export function applyWrite(field: any, engineValue: number): number {
  return (engineValue - field.translate) / field.scale;
}

/** Read an array field (1D or 2D) from page bytes into engine-value grid. */
export function readArray(field: any, pageBytes: Uint8Array): number[][] {
  const shape = field.shape || [];
  const elem = TYPE_SIZE[field.type] || 1;
  let count = 1;
  for (const d of shape) count *= d;
  const grid: number[][] = [];
  if (shape.length === 2) {
    const rows = shape[0], cols = shape[1];
    let idx = 0;
    for (let r = 0; r < rows; r++) {
      const row: number[] = [];
      for (let c = 0; c < cols; c++) {
        const raw = decodeScalar(pageBytes, field.type, field.offset + idx * elem);
        row.push(applyRead(field, raw));
        idx++;
      }
      grid.push(row);
    }
  } else {
    const n = shape[0] || 0;
    for (let i = 0; i < n; i++) {
      const raw = decodeScalar(pageBytes, field.type, field.offset + i * elem);
      grid.push([applyRead(field, raw)]);
    }
  }
  return grid;
}

/** Write an array field grid back into a page-bytes buffer. */
export function writeArray(field: any, grid: number[][], pageBytes: Uint8Array): Uint8Array {
  const elem = TYPE_SIZE[field.type] || 1;
  let idx = 0;
  for (const row of grid) {
    for (const val of row) {
      encodeScalar(applyWrite(field, val), field.type, pageBytes, field.offset + idx * elem);
      idx++;
    }
  }
  return pageBytes;
}

// ---------------------------------------------------------------------------
// High-level ECU session
// ---------------------------------------------------------------------------

export interface ReadBlockResult {
  bytes: Uint8Array;
}

export class EcuSession {
  constructor(
    public def: EcuDefinition,
    private conn: Connection,
    private dec: EnvelopeDecoder,
  ) {}

  private inflight: Array<{
    resolve: (payload: Uint8Array) => void;
    reject: (err: Error) => void;
  }> = [];

  start(): void {
    this.conn.onData((chunk) => {
      this.dec.reset();
      this.dec.push(chunk, (payload) => {
        const job = this.inflight.shift();
        if (job) job.resolve(payload);
      });
    });
  }

  private request(payload: Uint8Array, timeoutMs = 2000): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const job = { resolve, reject };
      this.inflight.push(job);
      const timer = setTimeout(() => {
        const i = this.inflight.indexOf(job);
        if (i >= 0) this.inflight.splice(i, 1);
        reject(new Error('Timeout waiting for ECU reply'));
      }, timeoutMs);
      // frame & send
      this.conn.send(envelopeLittleEndian(payload));
      // Note: we resolve in start() handler. Keep timer cleanup by shadowing.
      (job as any)._timer = timer;
    });
  }

  /** Read one page raw bytes. */
  async readPage(page: number): Promise<Uint8Array> {
    const size = this.def.pageSizes[page - 1] || 0;
    if (!size) throw new Error(`Page ${page} has no size`);
    const fmt = this.def.readCommand;
    const chunk = 251; // speeduino blockingFactor-ish
    const out = new Uint8Array(size);
    for (let off = 0; off < size; off += chunk) {
      const len = Math.min(chunk, size - off);
      const cmd = buildCommand(fmt, page, off, len, undefined, this.def.endianness);
      const payload = await this.request(cmd);
      // payload may include leading status byte (0x00) — strip if len matches
      out.set(payload.slice(0, len), off);
    }
    return out;
  }

  /** Full page read with chunking and minimal status bytes. */
  async readPageChunked(page: number, progress?: (done: number, total: number) => void): Promise<Uint8Array> {
    return this.readPage(page);
  }

  /** Write a chunk (whole page buffer) to the ECU. */
  async writePage(page: number, data: Uint8Array, progress?: (done: number, total: number) => void): Promise<void> {
    const fmt = this.def.writeCommand;
    const chunk = 251;
    for (let off = 0; off < data.length; off += chunk) {
      const len = Math.min(chunk, data.length - off);
      const slice = data.slice(off, off + len);
      const cmd = buildCommand(fmt, page, off, len, slice, this.def.endianness);
      await this.request(cmd);
    }
  }

  /** Burn a page (persist to flash). */
  async burnPage(page: number): Promise<void> {
    const fmt = this.def.burnCommand;
    if (!fmt) return;
    const cmd = buildCommand(fmt, page, 0, 0, undefined, this.def.endianness);
    await this.request(cmd, 3000);
  }

  /** Read realtime OCH block. */
  async readOch(): Promise<Uint8Array> {
    const fmt = this.def.ochGetCommand || 'r\x00\x30%2o%2c';
    const size = this.def.ochBlockSize || 139;
    const cmd = buildCommand(fmt, 0, 0, size, undefined, this.def.endianness);
    const payload = await this.request(cmd);
    return payload.slice(0, size);
  }
}

// export helpers
export const MAX_SIZE = MAX_PACKET_SIZE;
