#!/bin/sh

port="${STALWART_HTTP_PORT:-8080}"
case "$port" in ''|*[!0-9]*) exit 1 ;; esac

# The mail plan requires a PROXY header from trusted loopback connections.
exec curl --noproxy '*' --fail --silent --show-error \
    --connect-timeout 2 --max-time 3 --haproxy-protocol --output /dev/null \
    "http://127.0.0.1:${port}/healthz/ready"
