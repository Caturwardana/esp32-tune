// CRC32 with mHash-compatible polynomial, matching libretune-core's
// crc32fast-based CRC. crc32fast uses the standard CRC-32/ISO-HDLC
// (polynomial 0xEDB88320, reflected), so we can implement with a small table.
//
// Reference: libretune-core/src/protocol/packet.rs

// Build CRC32 lookup table (ISO-HDLC / zlib polynomial, reflected)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** Compute CRC32 (reflected, poly 0xEDB88320) over a byte array. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ data[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Speeduino network envelope (msEnvelope_1.0), little-endian:
 *   [len u16 LE][payload][crc32 u32 LE]
 * CRC covers the payload only (not the length prefix and not the status byte).
 */
export function envelopeLittleEndian(payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(2 + payload.length + 4);
  // length (little-endian)
  frame[0] = payload.length & 0xff;
  frame[1] = (payload.length >> 8) & 0xff;
  frame.set(payload, 2);
  const crc = crc32(payload);
  const crcBytes = new Uint8Array(4);
  new DataView(crcBytes.buffer).setUint32(0, crc, true); // little-endian
  frame.set(crcBytes, 2 + payload.length);
  return frame;
}
