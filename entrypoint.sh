#!/bin/sh
# Starts Xvfb on a free display, waits for its socket, then runs the gateway as this process (PID 1 signals reach bun)
set -e
n=99
while [ -e "/tmp/.X11-unix/X$n" ] || [ -e "/tmp/.X$n-lock" ]; do n=$((n + 1)); done
Xvfb ":$n" -screen 0 1920x1080x24 -nolisten tcp &
for _ in $(seq 1 50); do
    [ -S "/tmp/.X11-unix/X$n" ] && break
    sleep 0.1
done
export DISPLAY=":$n"
# Google Chrome and the driver extension. Without them the gateway still serves everything that needs no browser
bun src/chrome/install.ts || echo "[chrome] not ready: the browser features will answer 502" >&2
exec bun --max-http-header-size=65536 src/index.ts
