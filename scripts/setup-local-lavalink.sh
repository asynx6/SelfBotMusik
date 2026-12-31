#!/usr/bin/env bash
# Restore the local Lavalink 4.2.2 node (systemd --user unit: lavalink).
#
# Why 4.2.2 and not the latest: Lavalink >= 4.3.0 ships koe >= 3.1.0, whose
# DAVE (E2EE) frame poller returns before asking the provider for a frame while
# the channel's MLS group is pending. A bot ALONE in a voice channel never gets
# the key -> zero audio frames -> position stays 0 (connected=true, ping>0).
# Upstream: lavalink-devs/Lavalink#1244 ("Tracks end with cleanup a minute
# after the bot is left alone in a voice channel"). 4.2.2 (koe 3.0.0) is the
# last unaffected release.
#
# Usage: scripts/setup-local-lavalink.sh
set -euo pipefail

DIR="${HOME}/lavalink"
JAR="${DIR}/Lavalink.jar"
YT_PLUGIN="${DIR}/plugins/youtube-plugin-1.18.2.jar"

mkdir -p "${DIR}/plugins"

[ -f "${JAR}" ] || curl -sL -o "${JAR}" \
  https://github.com/lavalink-devs/Lavalink/releases/download/4.2.2/Lavalink.jar
[ -f "${YT_PLUGIN}" ] || curl -sL -o "${YT_PLUGIN}" \
  https://maven.lavalink.dev/releases/dev/lavalink/youtube/youtube-plugin/1.18.2/youtube-plugin-1.18.2.jar

cat > "${DIR}/application.yml" <<'YAML'
server:
  port: 2333
  address: 127.0.0.1
lavalink:
  server:
    password: "selfbotlocal"
    sources:
      youtube: false      # handled by the youtube plugin below
      bandcamp: true
      soundcloud: true
      twitch: true
      vimeo: true
      http: true
      local: false
    filters:
      volume: true
      equalizer: true
      karaoke: true
      timescale: true
      tremolo: true
      vibrato: true
      distortion: true
      rotation: true
      channelMix: true
      lowPass: true
    playerUpdateInterval: 5
    youtubeSearchEnabled: true
    soundcloudSearchEnabled: true
plugins:
  youtube:
    enabled: true
    clients: ["ANDROID_VR", "MUSIC", "WEB", "IOS"]
    remoteCipher:
      url: "https://cipher.kikkia.dev/"
      userAgent: "Mozilla/5.0"
logging:
  level:
    lavalink: INFO
  file:
    path: /tmp/lavalink.log
    rollingPolicy: NONE
YAML

systemctl --user enable lavalink
systemctl --user restart lavalink
for _ in $(seq 1 20); do
  curl -sf -m 3 -H "Authorization: selfbotlocal" http://127.0.0.1:2333/v4/info >/dev/null && break
  sleep 2
done
curl -sf -H "Authorization: selfbotlocal" http://127.0.0.1:2333/v4/info \
  | python3 -c 'import json,sys; print("local lavalink", json.load(sys.stdin)["version"]["semver"])'
echo "point the bot at it: POST /api/settings {lavaHost:'127.0.0.1',lavaPort:2333,lavaPass:'selfbotlocal',lavaSecure:false}"
