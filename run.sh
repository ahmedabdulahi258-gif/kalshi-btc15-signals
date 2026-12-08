#!/bin/bash
# Keeps relay server + publisher alive. Start with: setsid nohup ./run.sh &
# Watchdog: every 15s checks /health and data freshness; restarts a hung process.
cd "$(dirname "$0")"
loop() { while true; do "$@"; sleep 3; done; }
loop env PORT=8799 node server/server.js >> server/server.log 2>&1 &
loop node server/publisher.js >> server/publisher.log 2>&1 &
watchdog() {
  while true; do
    sleep 15
    if ! curl -sf -m 8 http://127.0.0.1:8799/health >/dev/null; then
      echo "$(date -u +%FT%TZ) watchdog: server not responding, restarting" >> server/server.log
      pkill -f "^/usr/local/lib/nodejs/node server/server.js"
    else
      # server alive but Kalshi data stale > 90s => restart server
      age=$(curl -s -m 8 http://127.0.0.1:8799/api/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(Math.round((Date.now()-j.kalshiAt)/1000))}catch(e){console.log(0)}})')
      if [ "${age:-0}" -gt 90 ]; then
        echo "$(date -u +%FT%TZ) watchdog: kalshi data ${age}s old, restarting server" >> server/server.log
        pkill -f "^/usr/local/lib/nodejs/node server/server.js"
      fi
    fi
    # publisher: newest local slot file older than 120s => restart publisher
    newest=$(ls -t server/datarepo/s/*.json 2>/dev/null | head -1)
    if [ -n "$newest" ] && [ $(( $(date +%s) - $(stat -c %Y "$newest") )) -gt 120 ]; then
      echo "$(date -u +%FT%TZ) watchdog: publisher stale, restarting" >> server/publisher.log
      pkill -f "^/usr/local/lib/nodejs/node server/publisher.js"
    fi
  done
}
watchdog &
wait
