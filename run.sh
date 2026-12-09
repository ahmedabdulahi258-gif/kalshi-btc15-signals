#!/bin/bash
# Supervisor: server and publisher each run in their own restart loop. A watchdog restarts a HUNG
# process (health endpoint dead, or published data stale). Start: setsid nohup ./run.sh &
cd "$(dirname "$0")"
NODE=/usr/local/lib/nodejs/node
server_loop() { while true; do echo "$(date -u +%FT%TZ) supervisor: starting server" >> server/server.log; PORT=8799 $NODE server/server.js >> server/server.log 2>&1; echo "$(date -u +%FT%TZ) supervisor: server exited ($?), restarting in 2s" >> server/server.log; sleep 2; done; }
publisher_loop() { while true; do echo "$(date -u +%FT%TZ) supervisor: starting publisher" >> server/publisher.log; $NODE server/publisher.js >> server/publisher.log 2>&1; echo "$(date -u +%FT%TZ) supervisor: publisher exited ($?), restarting in 2s" >> server/publisher.log; sleep 2; done; }
kill_exact() { for p in $(pgrep -f "^$NODE $1\$"); do
    # never kill a process that was (re)started in the last 40s: after a box freeze the log timestamps are old but the new process is fine
    et=$(ps -o etimes= -p "$p" 2>/dev/null | tr -d ' '); if [ -n "$et" ] && [ "$et" -lt 40 ]; then continue; fi
    kill "$p"; done; }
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
    # 2b) server polling stuck? last found:true poll in diag/srv.jsonl older than 45s => restart server
    lastfound=$(grep '"found":true' diag/srv.jsonl 2>/dev/null | tail -1 | sed -E 's/.*"t":([0-9]+).*/\1/')
    if [ -n "$lastfound" ]; then
      sage=$(( $(date +%s) - lastfound / 1000 ))
      if [ "$sage" -gt 45 ]; then echo "$(date -u +%FT%TZ) watchdog: server last successful Kalshi poll ${sage}s ago, restarting server" >> server/server.log; kill_exact "server/server.js"; fi
    fi
    # 3) publisher hung? judge by the LAST SUCCESSFUL PUSH in diag/pub.jsonl (the local slot file is written BEFORE the push,
    #    so its mtime can look fresh while the push is stuck). If >45s: kill publisher + leftover git children; the loop restarts it.
    lastok=$(grep '"ok":1' diag/pub.jsonl 2>/dev/null | tail -1 | sed -E 's/.*"t":([0-9]+).*/\1/')
    if [ -n "$lastok" ]; then
      page=$(( $(date +%s) - lastok / 1000 ))
      if [ "$page" -gt 45 ]; then
        echo "$(date -u +%FT%TZ) watchdog: no successful push for ${page}s, restarting publisher" >> server/publisher.log
        kill_exact "server/publisher.js"
        for g in $(pgrep -f "git.*datarepo.*push|git-remote-https|git send-pack"); do kill -9 "$g" 2>/dev/null; done
      fi
    fi
    # 3b) pushes succeed but the DATA inside is old (server not refreshing Kalshi) => restart server
    kd=$(grep '"ok":1' diag/pub.jsonl 2>/dev/null | tail -1 | sed -E 's/.*"kalshiAge":([0-9]+).*/\1/')
    if [ -n "$kd" ] && [ "$kd" -gt 60000 ]; then echo "$(date -u +%FT%TZ) watchdog: published data is $((kd/1000))s old, restarting server" >> server/server.log; kill_exact "server/server.js"; fi
  done
}
server_loop &
publisher_loop &
watchdog &
wait
