// Protocol self-test: verify command building + envelope match the real
// Speeduino wire format used by libretune-core.
// Run: npx tsx scripts/protocol-test.mts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

function loadTs(rel: string) {
  const full = join(import.meta.dirname, '..', 'src', rel);
  const src = readFileSync(full, 'utf8');
  return ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    fileName: full,
  }).outputText
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')
    .replace(/^export \{.*\};?$/gm, '');
}

let crc = loadTs('lib/crc.ts');
crc = crc.replace(/^export /gm, '');
let protocol = loadTs('lib/protocol.ts');
protocol = protocol.replace(/^import .*$/gm, '').replace(/^export /gm, '');
protocol = protocol.replace(/^export \{.*\};?$/gm, '');

const bundle = `${crc}\n//---- protocol ----\n${protocol}\nexport { buildCommand, envelopeLittleEndian, crc32, EnvelopeDecoder };`;
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));

const { buildCommand, envelopeLittleEndian, crc32, EnvelopeDecoder } = mod;

// 1. pageReadCommand "p%2i%2o%2c" page=2 offset=0 count=251, little-endian
// Expect: 'p' 0x02 0x00 0x00 0x00 0xFB 0x00
const read = buildCommand('p%2i%2o%2c', 2, 0, 251, undefined, 'little');
console.log('read cmd :', Array.from(read).map((b) => b.toString(16).padStart(2, '0')).join(' '));
console.log('  expect : p 02 00 00 00 fb 00');

// 2. ochGetCommand "r\$tsCanId\x30%2o%2c" with canid placeholder -> \x00, count 139
// The parser stores it verbatim; here substitute canid -> 0, so first byte after r is 0
const ochFmt = String.raw`r\x00\x30%2o%2c`;
const och = buildCommand(ochFmt, 0, 0, 139, undefined, 'little');
console.log('och cmd  :', Array.from(och).map((b) => b.toString(16).padStart(2, '0')).join(' '));
console.log('  expect : 72 00 30 00 00 8b 00');

// 3. envelope little-endian round-trip: payload [0x51]
const enc = envelopeLittleEndian(new Uint8Array([0x51]));
console.log('\nenvelope  :', Array.from(enc).map((b) => b.toString(16).padStart(2, '0')).join(' '));
console.log('  len LE  :', enc[0].toString(16), enc[1].toString(16), '(expect 01 00)');

// CRC over [0x51]
console.log('crc32([0x51]) =', crc32(new Uint8Array([0x51])).toString(16));

// 4. EnvelopeDecoder: feed a synthetic little-endian frame and get payload back
const dec = new EnvelopeDecoder();
let got: Uint8Array | null = null;
dec.push(enc, (p) => { got = p; });
console.log('decoded payload:', got ? Array.from(got).map((b) => b.toString(16)).join(' ') : 'NONE',
  '(expect 51)');

const crcMatch = () => {
  const stored = new DataView(enc.buffer, enc.byteOffset + 2 + 1).getUint32(0, true);
  const calc = crc32(new Uint8Array([0x51]));
  return stored === calc;
};
console.log('CRC verify ok:', crcMatch());

// 5. write command "M%2i%2o%2c%v" page=2, off=0, data [0x64]
const wr = buildCommand('M%2i%2o%2c%v', 2, 0, 1, new Uint8Array([0x64]), 'little');
console.log('\nwrite cmd :', Array.from(wr).map((b) => b.toString(16).padStart(2, '0')).join(' '));
console.log('  expect  : 4d 02 00 00 00 01 00 64');
