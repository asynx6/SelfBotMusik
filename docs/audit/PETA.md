# PETA — alur pintu masuk sampai keluar suara

SelfBotMusik: selfbot Discord (`discord.js-selfbot-v13`) + dashboard Express/WS +
SQLite. Audio diputar lewat salah satu dari dua engine:

- `LavalinkEngine` (Poru 5 → node Lavalink v4) — track online/encoded.
- `LocalEngine` (ffmpeg → PCM → `@discordjs/voice`) — file hasil download di disk.

`PlayerController` adalah satu-satunya pemilik antrian (`queue`, `currentIndex`,
loop, autoplay). `modules/player.js` adalah jalur legacy yang dipakai hanya bila
`playerController` gagal diinisialisasi.

## 1. Pencarian & pemutaran dari dashboard

```
DiscoverView (/pencarian)
  → POST /api/search {query}
      → ctx.searchTracks(query, "Web", {all:true})
          → modules/player.js searchTracks → _searchTracks
              → poru.resolve({query, source:"ytsearch"})
                  → node.rest.get /v4/loadtracks?identifier=...
          → serialise (id:null, encoded: item.track)
      → TIDAK menulis ke tabel tracks (read-only)
  → user klik "Putar" / "Antrian"
      → POST /api/queue/from-search {track, action}
          → library.upsertFromLavalink(info) (+ attachEncoded)
          → action=play  → pc.playNow([row], requester)
            action=queue → pc.enqueue([row], requester)
              → playCurrent()
                  → _resolveEngineType(track)
                      file_path ada + node remote → "local"
                      file_path ada + node lokal   → "lavalink" (stream /api/stream/:id)
                      online saja                  → "lavalink" (jika ready)
                  → _activateEngine(type) (handoff tanpa op-4 leave)
                  → engine.play(track, {volume, startMs})
                      LavalinkEngine.play:
                          file_path? → stream /api/stream/:id (node lokal)
                                     → _resolveRemote (node remote)
                          encoded?  → pakai blob
                          else      → _resolveWithRetry (resolve URI/judul)
                          metadata-only (spotify dll) → _mirrorToPlayable
                          rest.updatePlayer({track:{encoded}, paused:false})
                      LocalEngine.play:
                          spawn ffmpeg -i file -f s16le -ar 48000 -ac 2 pipe:1
                          createAudioResource → voiceConnection.subscribe(audioPlayer) → play
                  → _recordPlay → _startStallWatchdog → _emitState
```

Pintu masuk lain yang berujung sama:

- **LibraryView** → `POST /api/queue/play-now` / `/api/queue/add` / `/api/queue/play-next`
  dengan `trackIds` → `lib.getById` → `pc.playNow/enqueue/playNext`.
- **PlaylistDetailView "Putar Semua"** → `POST /api/queue/play-now` (semua id berurutan).
- **LikesView / HistoryView / DownloadsView / DiscoverView(recommendations)** → route antrian yang sama.
- **Legacy** `POST /api/play {query}` → `searchTracksFn(query, requester)` (tanpa `all`)
  → `lib.upsertFromLavalink` → `pc.playNow`.
- **Chat request Discord** (`@bot <query>`):
  `discord.js messageCreate` → `ctx.handleChatRequest`
  → `playerMod.searchTracksAuto(poru, query, requester, ["ytmsearch","spsearch","scsearch"])`
  → `library.upsertFromLavalink` → `pc.enqueue(rows)`.

## 2. Perpindahan lagu

```
engine "end" (Lavalink trackEnd/queueEnd atau LocalEngine Idle)
  → PlayerController._wireEngineListeners → _switching guard → next()
      loop=TRACK → playCurrent() (ulang lagu sama)
      loop=QUEUE → _rotateCurrentToEnd() → playCurrent()
      loop=OFF   → currentIndex+1 → playCurrent()
                   habis → autoplay.take(seed) → push → playCurrent()
                   autoplay kosong → stop()

POST /api/skip → pc.next()                      ← BUG: TRACK loop mengulang lagu sama,
                                                   tidak memakai guard _switching
POST /api/queue/jump → pc.jumpTo(fromUiIndex)   → playCurrent()
POST /api/queue/play-now → pc.playNow(tracks)   → sisipkan setelah currentIndex → playCurrent()
POST /api/queue/shuffle → pc.shuffle()          → acak upcoming
POST /api/queue/reorder → pc.reorder()          → pindah posisi upcoming
DELETE /api/queue/:idx → pc.removeAt()
POST /api/clear → pc.clearQueue()               → sisakan lagu current
POST /api/stop → pc.stop() → leaveVC(true)
POST /api/pause → pc.togglePause() → engine.pause/resume
POST /api/volume → pc.setVolume() → _scheduleVolumeApply → engine.setVolume
POST /api/loop → pc.setLoop()/cycleLoop()
```

Stall watchdog: `_startStallWatchdog()` tiap 1 s; bila posisi < 500 ms setelah
15 s → tanya node (`getLivePositionMs`) → reload sekali (`playCurrent`) atau
fallback LocalEngine untuk file lokal → skip. Timer memakai generasi
(`_stallGen`) dan referensi item antrian (`_stallTrackRef`).

## 3. Voice & Lavalink

```
boot ready → ensurePoru()
  → poru.init() (userId, raw packet listener)
  → dropStalePoruPlayer()
  → nodeCandidates(rt): [main(config), cadangan-1..3]
      → connectCandidate: removeNode("main") → addNode → waitForReady(op:"ready")
  → wirePoruEvents: raw ready → State.connected=true, activeNode=host:port
                   nodeDisconnect → State.connected=false → scheduleLavalinkReconnect()
boot auto-rejoin → joinVC(guildId, channelId, {lavalinkUp})
  → hasLavalink ? poru.createConnection + push cached voice (voice-bridge)
                : connectLocalVoice(@discordjs/voice)
  → voiceStateUpdate (discord.js) → bot keluar VC → tryReconnectVC / watchdog 60 s
```

Handoff engine (Lavalink ↔ Local) tidak mengirim op-4 leave; kredensial voice
terakhir di-cache `voice-bridge` (`getLatest`/`prime`) dan di-push ke node
Lavalink lewat `updatePlayer({voice})` karena Discord tidak mengirim
`VOICE_SERVER_UPDATE` baru saat bot sudah di channel.

## 4. Unduh / upload / library

```
POST /api/downloads {trackIds} → downloads.enqueue → processQueue (yt-dlp)
  → handleSpawnSuccess → library.attachFile(file_path, sha256, format)
POST /api/library/upload (multipart) → uploads.handleUpload
  → parseAudioFile (music-metadata) → dedup sha256 → INSERT tracks → tulis file+cover
GET  /api/library/tracks → library.list
DELETE /api/library/tracks/:id/file → library.removeFile
DELETE /api/library/tracks/:id → library.remove
GET  /api/library/tracks/:id/cover → sendFile cover
GET  /api/stream/:id → range stream file lokal (dipakai Lavalink node lokal)
```

## 5. Playlist / likes / history / autoplay

```
GET/POST/PATCH/DELETE /api/playlists... → modules/playlists.js (SQLite)
GET/POST /api/likes/:trackId → modules/likes.js
GET /api/history → modules/history.js (diisi PlayerController._recordPlay via db)
GET /api/recommendations → modules/recommendations.js
POST /api/autoplay → enabled toggle / manual queue
autoplay service (modules/autoplay.js): prepare(seed) → pool library + search
  ("artist mix"/"artist radio") → pick per artis → buffer; take(seed)
```

## 6. Auth / settings / token / WS

```
POST /api/auth/login (rate limit 10 gagal/menit/IP) → JWT cookie auth_token
POST /api/auth/change-password, /logout, GET /api/auth/status
GET/POST /api/settings → runtime.applyRuntimeConfig
POST/DELETE /api/bot-token → validasi ke Discord → simpan → restart
POST /api/fingerprint → simpan preset/UA → restart
GET /api/state → stateMod.snapshot() + pc.getSnapshot()
WS: broadcaster coalesce 150 ms, heartbeat 30 s, drop >1 MB
GET /healthz (tanpa auth)
GET /api/stream/:id (tanpa auth, khusus Lavalink lokal)
```

## 7. Titik rawan yang diaudit

1. `_mirrorToPlayable` mengambil hasil pertama tanpa skor/durasi → Spotify bisa memutar lagu lain.
2. `_isMetadataOnly` menganggap semua Spotify metadata-only tanpa cek `/v4/info`/posisi.
3. `_resolveRemote` mengambil `tracks[0]` dari pencarian teks.
4. `/api/skip` → `next()` mengulang lagu yang sama saat loop TRACK.
5. `next()` dari API tanpa guard `_switching` → balapan dengan track end/stall.
6. `/api/play` tanpa `opts.all` → playlist hanya lagu pertama.
7. Jalur legacy `modules/player.js` masih bisa dipakai bila `playerController` null.
8. Stall watchdog memanggil `playCurrent()` dari timer → cek balapan stop/pause/skip.
