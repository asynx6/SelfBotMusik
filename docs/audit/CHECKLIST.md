# CHECKLIST AUDIT — SelfBotMusik

Status: `TODO` · `TEST` (ada test gagal) · `FIXED` (fix + test lulus + commit) ·
`LIVE` (diverifikasi live) · `N/A` (tidak bisa diverifikasi di sesi ini)

Baseline: Node 22.23.4, `npm test` = 248 tests / 247 pass / 0 fail / 0 cancelled / 1 skipped
(setelah fix `waitForReady` unref timer, commit `aca9a3c`).

## Fitur

| # | Fitur | Status | Akar masalah | File diubah | Test | Commit |
|---|-------|--------|--------------|-------------|------|--------|
| 0 | Baseline test (4 cancelled di poru-events) | FIXED | `waitForReady` memakai `timer.unref()` → event loop Node 22 habis sebelum timeout → node:test membatalkan promise | `modules/poru-manager.js` | `test/poru-events.test.js` (11/11) | `aca9a3c` |
| 1 | Koneksi Lavalink & voice | LIVE (sebelum audit) | — | — | `test/poru-events.test.js`, `voice-bridge.test.js` | `1ee0b97` |
| 2 | Pencarian teks/URL/YouTube playlist/SoundCloud | FIXED | `/api/play` memanggil search tanpa `opts.all` → playlist hanya lagu pertama; satu baris rusak membatalkan seluruh playlist | `modules/webserver.js` | `test/search-sources.test.js`, `test/play-playlist.test.js` | lihat commit |
| 3 | Spotify track/playlist/album | FIXED (mock; live BELUM DIVERIFIKASI) | `_mirrorToPlayable` ambil `tracks[0]` tanpa skor/durasi; `_isMetadataOnly` buang mirror bawaan node tanpa cek `/v4/info` + posisi; tidak ada cache pemetaan | `modules/track-matching.js` (baru), `modules/engines/lavalink.js`, `modules/library.js`, `modules/database.js` (tabel `track_mappings`), `index.js` | `test/spotify-matching.test.js` (29 kasus: 22 pure + 7 engine), `test/lavalink-playable-source.test.js`, `test/playlist-failure.test.js` | `d90ca28` |
| 4 | Play/pause/resume/stop/seek | FIXED (stop/pause) | Stop tidak membatalkan transisi stall yang tertunda; pause bisa diabaikan watchdog | `modules/player-controller.js` | `test/skip-stability.test.js` (stop/pause vs stall), `test/player-controller.test.js` | `422d0c6` |
| 5 | Skip/jump/loop/shuffle | FIXED | `/api/skip` → `next()` memutar ulang lagu sama di TRACK loop; transisi tidak diserialkan (skip dobel/track end/stall balapan) | `modules/player-controller.js`, `modules/webserver.js` | `test/skip-stability.test.js`, `test/webserver-skip.test.js` | `422d0c6` |
| 6 | Antrian add/play-next/play-now/reorder/remove/clear | FIXED | Jalur legacy `modules/player.js` (antrian Poru) masih dipakai webserver/ctx saat pc null; `stopAll` memanggil dua pemilik antrian | `modules/webserver.js`, `index.js` | `test/play-playlist.test.js`, `test/webserver-api.test.js` | lihat commit |
| 7 | Chat request Discord | FIXED (fallback legacy dihapus) | Fallback `ctx.enqueue` memakai antrian Poru bila controller belum siap | `index.js` | `test/chat-requests.test.js` | lihat commit |
| 8 | Volume & loudness leveling | TODO | | | | |
| 9 | Download/upload/library/cover/dedup | TODO | | | | |
| 10 | Playback file lokal & handoff engine | LIVE (sebelum audit) | — | — | `test/offline-regression.test.js`, `engines.test.js` | `1ee0b97` |
| 11 | Playlist buatan sendiri, Liked Songs, riwayat | TODO | | | | |
| 12 | Autoplay & rekomendasi | TODO | | | | |
| 13 | Auth, settings, token, keamanan route & stream | FIXED | `/api/stream/:id` terbuka tanpa auth untuk publik; parsing Range tidak valid crash/416 salah; WebSocket dashboard menerima koneksi tanpa cookie sesi | `modules/webserver.js`, `modules/auth.js`, `modules/engines/lavalink.js`, `index.js` | `test/websocket.test.js`, `test/webserver-api.test.js` (stream range/token), `test/auth.test.js` | lihat commit |
| 14 | Dashboard: tombol, WebSocket, refresh, dua tab | FIXED | Tombol Unduh / Tambah-ke-playlist di hasil pencarian mengirim `trackId:null` (selalu gagal) + React key null; bundle public/ di-rebuild | `web/src/pages/DiscoverView.jsx`, `public/` (hasil build) | build `vite build`; `test/websocket.test.js`, `test/webserver-api.test.js` | lihat commit |
| 15 | Restart proses, supervise.js, memori | TODO | | | | |

## Route di `modules/webserver.js`

| Method | Path | Fitur | Status |
|--------|------|-------|--------|
| GET | `/healthz` | liveness probe | TODO |
| GET | `/playlist/:id`, `/login`, tab paths | shell SPA | TODO |
| GET | `/api/auth/status` | auth | TODO |
| POST | `/api/auth/login` | auth + rate limit | TODO |
| POST | `/api/auth/logout` | auth | TODO |
| POST | `/api/auth/change-password` | auth | TODO |
| GET | `/api/state` | state snapshot | TODO |
| GET | `/api/config` | settings publik | TODO |
| POST | `/api/bot-token` | token Discord | TODO |
| DELETE | `/api/bot-token` | token Discord | TODO |
| POST | `/api/fingerprint` | fingerprint browser | TODO |
| POST | `/api/connect` | join VC + Lavalink | TODO |
| POST | `/api/disconnect` | leave VC | TODO |
| POST | `/api/play` | play via query (legacy) | TODO |
| POST | `/api/skip` | skip | TODO |
| POST | `/api/stop` | stop + leave VC | TODO |
| POST | `/api/pause` | pause/resume | TODO |
| POST | `/api/volume` | volume | TODO |
| POST | `/api/loop` | loop mode | TODO |
| POST | `/api/clear` | clear queue | TODO |
| DELETE | `/api/queue/:idx` | remove antrian | TODO |
| POST | `/api/search` | search | TODO |
| GET | `/api/library/tracks` | library list | TODO |
| POST | `/api/library/upload` | upload | TODO |
| DELETE | `/api/library/tracks/:id/file` | hapus file | TODO |
| DELETE | `/api/library/tracks/:id` | hapus lagu | TODO |
| GET | `/api/library/tracks/:id/cover` | cover | TODO |
| POST | `/api/downloads` | enqueue download | TODO |
| GET | `/api/downloads` | list download | TODO |
| DELETE | `/api/downloads/:id` | cancel download | TODO |
| POST | `/api/queue/from-search` | play/queue hasil search | TODO |
| POST | `/api/queue/add` | add by id | TODO |
| POST | `/api/queue/play-now` | play now | TODO |
| POST | `/api/queue/play-next` | play next | TODO |
| POST | `/api/queue/shuffle` | shuffle | TODO |
| POST | `/api/queue/reorder` | reorder | TODO |
| POST | `/api/queue/jump` | jump | TODO |
| GET | `/api/playlists` | list playlist | TODO |
| POST | `/api/playlists` | buat playlist | TODO |
| GET | `/api/playlists/:id` | detail playlist | TODO |
| PATCH | `/api/playlists/:id` | edit playlist | TODO |
| DELETE | `/api/playlists/:id` | hapus playlist | TODO |
| GET | `/api/playlists/:id/tracks` | isi playlist | TODO |
| POST | `/api/playlists/:id/tracks` | tambah lagu | TODO |
| DELETE | `/api/playlists/:id/tracks/:trackId` | hapus lagu | TODO |
| POST | `/api/playlists/:id/reorder` | reorder playlist | TODO |
| GET | `/api/likes` | list liked | TODO |
| POST | `/api/likes/:trackId` | toggle like | TODO |
| GET | `/api/likes/:trackId` | cek like | TODO |
| GET | `/api/history` | riwayat | TODO |
| GET | `/api/recommendations` | rekomendasi | TODO |
| POST | `/api/autoplay` | toggle/manual autoplay | TODO |
| POST | `/api/settings` | simpan settings | TODO |
| GET | `/api/stream/:id` | stream file lokal | TODO |
