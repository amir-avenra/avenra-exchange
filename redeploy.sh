#!/bin/bash
# AVENRA exchange redeploy — run on the VPS as root, ONE command:
#   cd ~/exchange-deploy && bash redeploy.sh
# (The first time, the script itself is not on the server yet, so fetch it
# with `git pull` first:  cd ~/exchange-deploy && git pull && bash redeploy.sh`)
#
# What it does: pull the latest code, install deps if they changed,
# restart ONLY the exchange node server, and print /health.
#   * The restart relies on the watchdog (the `while true` loop): killing
#     the node process makes the watchdog bring it back with the new code.
#   * It never touches the casino (port 3001) or the exchange tunnel.
#   * The kill loop matches node processes by working directory, so the
#     casino server (~/casino-server) is safe. Never `pkill -x node`.
#   * Schema changes (e.g. the v3 frozen columns) are rare and manual —
#     they are NOT done here.
set -e
cd ~/exchange-deploy
git pull
git log --oneline -1
npm install --no-audit --no-fund
# Node >= 24 names its main thread "MainThread", so `pgrep -x node` misses
# it — match the server by its command line as well (anchored, so the
# watchdog bash and this script itself never match). The cwd filter keeps
# the casino server safe.
PIDS=$( (pgrep -x node; pgrep -f "^node server[.]js$" 2>/dev/null) | sort -u )
for p in $PIDS; do if [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "/root/exchange-deploy" ]; then kill $p && echo "killed $p" || true; fi; done
sleep 8
if curl -s --max-time 5 http://localhost:3000/health | grep -q '"status":"ok"'; then
  echo "server is back:"
  curl -s http://localhost:3000/health; echo
  exit 0
fi
if pgrep -f "PORT=3000 node server.js" > /dev/null; then
  echo "watchdog is alive but the server is not back yet - waiting a bit more"
  sleep 7
  curl -s http://localhost:3000/health || echo "HEALTH CHECK FAILED - see server.log"; echo
  exit 0
fi
echo "watchdog is dead - starting it"
nohup bash -c 'while true; do env NODE_ENV=production PORT=3000 node server.js >> server.log 2>&1; sleep 5; done' > /dev/null 2>&1 &
sleep 7
curl -s http://localhost:3000/health || echo "HEALTH CHECK FAILED - see server.log"; echo
