# Protokol Wire Format

Ringkasan spesifikasi serial Speeduino yang diimplementasikan `web/src/lib/protocol.ts`.
Source of truth: `../LibreTune/crates/libretune-core/src/protocol/*` dan
`reference_speeduino.ini` dari repo `speeduino/speeduino` (GPL-2.0).

## Envelope

```
[ len u16 LE ] [ payload ... ] [ crc32 u32 LE ]
```

- `len` = panjang payload (little-endian)
- `crc32` atas **payload saja** (bukan termasuk header), CRC-32 biasa
  (IEEE/ISO-HDLC, init 0xFFFFFFFF, reflected — sama dengan `crc32fast` Rust
  dan `zlib.crc32` Node).
- Contoh payload `[0x51]` → envelope `01 00 51 ef 8e 6e ce`
  (len=0x0001, crc=0xce6e8eef).

## Command formats (dari `[MegaTune]`)

| Nama | Format string | Arti |
|---|---|---|
| `pageReadCommand` | `p%2i%2o%2c` | baca `%2c` byte dari page `%2i` offset `%2o` |
| `pageValueWrite` | `M%2i%2o%2c%v` | tulis `%2c` byte (`%v`) ke page `%2i` offset `%2o` |
| `burnCommand` | `B%2i` | burn (flash) page `%2i` |
| `ochGetCommand` | `r\$tsCanId\x30%2o%2c` | baca OCH block; `\x30` = selector OCH |

`%2i` = u16 page, `%2o` = u16 offset, `%2c` = u16 count, `%v` = data byte.
Semua little-endian.

### Contoh byte terverifikasi

| Command | Bytes | Catatan |
|---|---|---|
| pageRead p0x2 | `70 02 00 00 00 fb 00` | page 2, off 0, count 251 (blockingFactor) |
| OCH read | `72 00 30 00 00 8b 00` | canId 0, selector 0x30, count 139 (ochBlockSize) |
| page write | `4d 02 00 00 00 01 00 64` | page 2, off 0, data `[0x64]` |

## Chunking (blockingFactor)

`blockingFactor = 251` (UART). Baca/tulis page dipecah jadi chunk ≤ 251 byte;
urutan offset menerus. `protocol.ts` memakai 251 byte per command.

## Output Channels (OCH)

- `ochBlockSize = 139` byte
- `ochGetCommand` di-envelope-kan (minta) → jawaban di-envelope-kan (139 B payload)
- Layout ditentukan `[OutputChannels]` di INI: offset per field, tipe, scale,
  translate, bits `[lo:hi]`, dan computed `{expr}`.
- Contoh: `rpm` U16 @14, `map` U16 @4, `afr` U08 @10×0.1, `batteryVoltage` U08 @9×0.1,
  `coolant`/`iat` computed.

## Type sizes

| Type | Bytes | Signed | Range |
|---|---|---|---|
| U08 / S08 | 1 | S=ya | 0..255 / -128..127 |
| U16 / S16 | 2, LE | S=ya | 0..65535 / -32768..32767 |
| U32 / S32 | 4, LE | S=ya | 32-bit |

## Keamanan protokol

- Tidak ada parity/checksum di luar CRC envelope (hanya CRC32 seperti Speeduino).
- Rows datalog dengan jumlah kolom salah di-drop (bukan ditulis salah).
- Semua write/burn menunggu konfirmasi UI; tidak ada auto-write.

## Verifikasi otomatis

`web/scripts/protocol-test.mts` membuktikan command builder menghasilkan byte
persis di atas, envelope little-endian benar, dan CRC cocok dengan `zlib`
(`crc32([0x51]) == ce6e8eef`).
