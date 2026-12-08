#!/bin/bash
# Keeps relay server + Cloudflare quick tunnel + publisher alive. Start with: setsid nohup ./run.sh &
cd "$(dirname "$0")"
loop() { while true; do "$@"; sleep 3; done; }
loop env PORT=8799 node server/server.js >> server/server.log 2>&1 &
loop node server/publisher.js >> server/publisher.log 2>&1 &
wait
