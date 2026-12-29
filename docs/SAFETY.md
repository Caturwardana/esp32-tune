# Keselamatan Tuning (Safety)

Ini ECU mobil sungguhan. Hati-hati, dan pahami dulu sebelum dipakai di mobil.

## Sebelum mulai

- **Backup tune** — `Save tune` (💾) dulu, simpan JSON cadangan sebelum ubah
  apa pun. Lebih baik lagi: burn kondisi kerja yang sudah terbukti sebelum
  mengutak-atik.
- Pahami mesin: jangan set VE/timing tanpa paham efeknya.
- Kerja di area berventilasi (knalpot CO beracun), mesin stabil/setir terkunci.

## Interaksi dengan ECU

- **Tidak ada auto-write.** Semua perubahan dikirim hanya saat kamu klik
  **Send to ECU**. Tidak ada penulisan otomatis saat halaman dibuka.
- **Send to ECU** menulis ke **RAM** ECU (hilang saat ECU restart / re-flash).
- **Burn** menulis ke **flash** (permanen sampai di-burn lagi). Selalu konfirmasi
  ganda — burn tidak bisa di-undo dari sini (restore manual dari backup).
- Jika ragu, jangan burn; cukup uji di RAM dulu, stop mesin, putuskan.
- Aturan yang sama berlaku untuk **settings (constants)**: di panel settings,
  `Send` menulis ke RAM dulu, lalu `Burn` sendiri untuk menyimpan ke flash.
- **Mode OFFLINE** di panel settings: kamu bisa mengubah nilai tanpa ESP32
  (dibaca dari default INI); perubahan tersimpan sebagai **draft** dan baru
  dikirim saat terhubung (tombol Send). Ini tetap perubahan nyata — jangan
  berasumsi draft = tersimpan di ECU sebelum terlihat `● LIVE`.

## AutoTune

- Hanya tabel **VE/fuel** yang bisa di-auto-tune (guard di kode).
- **Authority clamp** membatasi seberapa besar tiap koreksi; **baseWeight**
  default besar dulu. Jangan menaikkan `apply authority %` ke 100 sebelum
  yakin.
- **Cell-lock** (ketuk sel) untuk mengunci sel dari koreksi.
- AutoTune butuh data mesin stabil (idle/beban konstan); jangan percaya
  koreksi saat transien.
- AFR yang masuk harus valid (10.0–19.5), CLT dalam window, dan fuel-cut
  diabaikan. Kalau filter memblokir semua sampel, itu **bukan** alasan untuk
  menurunkan filter — itu tanda membaca data yang salah.

## Datalog

- Rekam hanya untuk analisis; CSV tidak menulis ke ECU.
- Row malformed di-drop dan dihitung — jangan abaikan kalau `malformed > 0`
  (indikasi serial tidak stabil).

## Settings & Preferensi lokal

- Preferensi lokal (`lt.theme` / `lt.units` / `lt.preset` / `lt.autocommit`)
  hanya memengaruhi tampilan browser di HP — **bukan** pengaturan ECU.
- `autocommit` dipakai untuk operasi lokal (snapshot/undo), bukan untuk
  menulis ECU: tulis ke ECU tetap hanya via **Send**/**Burn** eksplisit.

## Versi & Snapshots

- Snapshot versi tune tersimpan di **IndexedDB browser HP** — lokal, bukan
  backup terpusat. Hapus data situs / ganti HP berarti riwayat hilang.
- Export JSON berkala untuk cadangan yang aman.


## Saat ragu

- Jangan mengemudi dengan AutoTune aktif. Tuning biasanya dilakukan kondisi
  berhenti/roller/garasi.
- Uji perubahan kecil, pantau AFR/EGT/detonasi (kalau ada).
- Status `connected` di UI ≠ jaminan sinyal WiFi stabil; kalau WebSocket drop
  saat burn bisa mengakibatkan state tidak diketahui — pastikan sinyal kuat
  sebelum burn.

## Disclaimer

Project ini alat tuning modern, belum diverifikasi di ECU nyata oleh pembuatnya.
Gunakan sepenuhnya atas tanggung jawab kamu. Kerusakan mesin/Ecu akibat
tuning yang salah bukan tanggung jawab pengembang.
