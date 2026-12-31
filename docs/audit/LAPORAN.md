# LAPORAN AUDIT — SelfBotMusik

Branch: `fix/stabilisasi` (tidak ada commit ke `main`, tidak ada force push).
Node: v22.23.4. `better-sqlite3` di-rebuild untuk ABI Node 22.

## Hasil test

`npm test` dijalankan **3 kali berturut-turut**:

```
RUN 1: tests 301 | pass 300 | fail 0 | cancelled 0 | skipped 1
RUN 2: tests 301 | pass 300 | fail 0 | cancelled 0 | skipped 1
RUN 3: tests 301 | pass 300 | fail 0 | cancelled 0 | skipped 1
```

1 test skipped adalah `test/binaries.test.js` "non-executable files are rejected
on POSIX" yang memang di-skip di Windows (`skip: process.platform === "win32"`).

Frontend sudah di-build ulang: `web/` → `public/assets/index-DG7gunAa.js`
(cocok dengan source terakhir).

## Yang sudah beres dan buktinya

| # | Perbaikan | Bukti | Commit |
|---|-----------|-------|--------|
| 0 | Baseline: 4 test `poru-events` cancelled di Node 22 | `waitForReady` memakai `timer.unref()` → event loop habis sebelum timeout. Timer tidak lagi di-unref. `test/poru-events.test.js` 11/11 lulus. | `aca9a3c` |
| 1 | Spotify memutar lagu salah (prioritas tertinggi) | Modul baru `modules/track-matching.js`: tolak remix/cover/live/karaoke/sped up/slowed/nightcore/instrumental, tolak selisih durasi >5 detik, skor kemiripan judul + artis (termasuk typo ringan) + durasi, ISRC dicoba lebih dulu, kandidat salah di urutan pertama tetap kalah. Native mirror node hanya dipakai kalau `/v4/info` mendukung DAN posisi playback benar-benar bergerak; kalau tidak, cari mirror lalu **gagal jelas** bila tak ada yang cocok. Mapping tersimpan di tabel `track_mappings` dan dipakai ulang. Metadata Spotify di library tidak ditimpa. **29 test** di `test/spotify-matching.test.js` (22 pure + 7 engine) + `test/lavalink-playable-source.test.js`. | `d90ca28`, `a7b33bb` |
| 2 | Playlist/album lewat `/api/play` hanya memutar lagu pertama; satu lagu rusak membatalkan semua | `/api/play` minta `all:true`, lewati baris rusak, kirim semua baris berurutan ke `playNow`. Satu lagu gagal saat playback tidak menghentikan sisanya. Test: `test/play-playlist.test.js`, `test/search-sources.test.js`, `test/playlist-failure.test.js`. | `3d2718e` |
| 3 | Skip terasa mati saat loop TRACK; klik cepat/race bisa dobel loncat | `PlayerController.skip()` memajukan tepat satu lagu (loop TRACK tetap aktif untuk lagu baru), `/api/skip` memakai `skip()`. Semua transisi (enqueue/playNow/next/skip/jump/stop/disconnect/stall) lewat satu rantai terserialisasi; track-end yang balapan dengan skip tidak dobel maju; stop/pause membatalkan aksi stall yang tertunda. Test: `test/skip-stability.test.js` (8), `test/webserver-skip.test.js`. | `422d0c6` |
| 4 | Dua pemilik antrian (Poru vs PlayerController) | Fallback legacy `ctx.enqueue/skipTrack/...` dan `playerMod.stopAll` dihapus dari jalur server; route playback mengembalikan 503 bila controller tidak tersedia. Test: `test/webserver-api.test.js`, `test/play-playlist.test.js`. | `3d2718e` |
| 5 | Keamanan `/api/stream/:id` & WebSocket dashboard | Stream: wajib loopback / cookie sesi / token HMAC (`?token=` disisipkan `LavalinkEngine`); parsing Range diperbaiki (206 benar, 416 untuk range invalid/unsaturated, suffix range). WebSocket menolak upgrade tanpa cookie sesi valid. Test: `test/webserver-api.test.js`, `test/websocket.test.js`, `test/auth.test.js`. | `1f23a60` |
| 6 | Tombol di halaman pencarian gagal (trackId null) | `DiscoverView` tidak lagi menampilkan tombol Unduh / Tambah-ke-playlist untuk hasil yang belum tersimpan (id null) dan memakai React key stabil. Build ulang `public/`. | `1f23a60` |

Fitur yang diverifikasi lewat test yang sudah ada tanpa bug baru ditemukan:
volume/loudness (8), download/upload/library/cover/dedup (9), playlist/likes/history (11),
autoplay/rekomendasi (12), auth/settings/token (13), broadcaster/healthz (15).

## BELUM DIVERIFIKASI LIVE

Sesi ini tidak bisa menguji live karena koneksi ke node Lavalink publik
(`lava-v4.millohost.my.id`) timeout dan tidak ada voice channel/token yang boleh
dipakai untuk uji suara. Semua di bawah ini diuji dengan mock/unit test saja:

- **Spotify live**: pemilihan mirror, verifikasi native `/v4/info` + posisi, dan cache mapping belum diuji ke lagu Spotify asli di node produksi.
- **Lavalink reconnect live**: node putus lalu kembali (backoff) belum diuji ulang di sesi ini (sebelum audit pernah diverifikasi live di commit `1ee0b97`).
- **Handoff voice Lavalink ↔ LocalEngine**: pernah diverifikasi live sebelum audit (`1ee0b97`); belum diuji ulang setelah perubahan audit.
- **Download yt-dlp live** dan **upload file audio asli**: hanya diuji dengan mock/binary fixture.
- **Chat request Discord** (mention `@bot`): handler Discord asli belum diuji; logika pencarian/playlist diuji via `test/chat-requests.test.js`.
- **Supervisor restart / recycle memori** di host nyata: belum dijalankan; hanya `/healthz` yang diuji.

## Yang masih rusak / catatan

- Tidak ada bug terbuka yang diketahui pada fitur yang diaudit di branch ini.
- Pencarian teks sengaja mengembalikan **satu hasil terbaik** (kontrak lama, diuji di `test/websocket`/`test/chat-requests.test.js`); bukan bug.
- `seek` tidak ada di API/UI (N/A).
- `modules/player.js` masih menyimpan fungsi antrian legacy (`enqueue`, `skipTrack`, dll.) tetapi tidak lagi dipanggil server; fungsi pencarian (`searchTracks`, `searchTracksAuto`) tetap dipakai.

## Langkah test manual untuk kamu (maks. 15)

1. `git checkout fix/stabilisasi`, lalu `npm install` (postinstall menambal Poru) dan `npm test`.
2. Pastikan node Lavalink di Pengaturan → Lavalink online; isi host/port/password yang benar.
3. Jalankan bot: `npm start` (atau `npm run start:supervised`).
4. Buka dashboard, login, klik **Hubungkan ke Voice**.
5. Cari lagu teks biasa → klik **Putar** → pastikan terdengar suara dan posisi berjalan.
6. Tempel link **playlist YouTube** di kolom cari → pastikan semua lagu muncul berurutan → **Tambah Semua**.
7. Tempel link **track Spotify** → klik **Putar** → pastikan yang diputar adalah lagu yang sama (bukan remix/cover), judul/artis/cover di dashboard tetap milik Spotify.
8. Tempel link **playlist/album Spotify** → **Tambah Semua** → pastikan semua masuk antrian berurutan; satu lagu gagal tidak menghentikan sisanya.
9. Set loop **TRACK**, lalu klik **Skip** → pastikan pindah ke lagu berikutnya (bukan mengulang lagu yang sama).
10. Klik **Skip** 5–10 kali cepat → pastikan tidak dobel putar/loncat acak dan tidak diam.
11. Klik **Stop** → pastikan benar-benar berhenti (tidak hidup lagi setelah ±15 detik).
12. Putar lagu online lalu lagu hasil **Unduh** (offline) → pastikan bot tidak keluar/masuk VC (tidak ada log `Bot dropped out of VC`).
13. Cek tombol **Unduh** dan **Tambah ke playlist** di Perpustakaan/Playlist; di hasil pencarian keduanya memang tidak tampil sampai lagu disimpan.
14. Buka dashboard di dua tab → pastikan status/antrian sinkron; refresh halaman tetap di tab yang sama.
15. Cek `/healthz` di browser (`http://localhost:3434/healthz`) → `ok: true`, dan log terminal tidak ada error berulang.
