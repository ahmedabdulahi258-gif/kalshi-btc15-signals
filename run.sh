#!/bin/bash
# Supervisor: server and publisher each run in their own restart loop. A watchdog restarts a HUNG
# process (health endpoint dead, or published data stale). Start: setsid nohup ./run.sh &
cd "$(dirname "$0")"
NODE=/usr/local/lib/nodejs/node
server_loop() { while true; do echo "$(date -u +%FT%TZ) supervisor: starting server" >> server/server.log; PORT=8799 $NODE server/server.js >> server/server.log 2>&1; echo "$(date -u +%FT%TZ) supervisor: server exited ($?), restarting in 2s" >> server/server.log; sleep 2; done; }
publisher_loop() { while true; do echo "$(date -u +%FT%TZ) supervisor: starting publisher" >> server/publisher.log; $NODE server/publisher.js >> server/publisher.log 2>&1; echo "$(date -u +%FT%TZ) supervisor: publisher exited ($?), restarting in 2s" >> server/publisher.log; sleep 2; done; }
kill_exact() { for p in $(pgrep -f "^$NODE $1\$"); do kill "$p"; done; }
watchdog() {
  while true; do
    sleep 15
    # 1) server process missing?
    if ! pgrep -f "^$NODE server/server.js\$" >/dev/null; then echo "$(date -u +%FT%TZ) watchdog: server process missing (loop will restart it)" >> server/server.log; fi
    # 2) server hung? health must answer within 6s
    if pgrep -f "^$NODE server/server.js\$" >/dev/null && ! curl -s -f -m 6 http://127.0.0.1:8799/health >/dev/null; then
      echo "$(date -u +%FT%TZ) watchdog: server health check failed, restarting server" >> server/server.log
      kill_exact "server/server.js"
    fi
    # 3) publisher hung? local newest slot file older than 60s
    newest=$(ls -t server/datarepo/s/*.json 2>/dev/null | head -1)
    if [ -n "$newest" ]; then
      age=$(( $(date +%s) - $(stat -c %Y "$newest") ))
      if [ "$age" -gt 60 ]; then echo "$(date -u +%FT%TZ) watchdog: publisher stale ${age}s, restarting publisher" >> server/publisher.log; kill_exact "server/publisher.js"; fi
    fi
  done
}
server_loop &
publisher_loop &
watchdog &
wait
