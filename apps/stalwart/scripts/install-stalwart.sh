#!/bin/sh
set -eu

upstream_version="$(/usr/local/bin/stalwart --version)"
stalwart_download="$(mktemp)"
trap 'rm -f "$stalwart_download"' EXIT

curl -fsSL --retry 3 --max-time 180 \
    -o "$stalwart_download" \
    https://github.com/IIRoan/solace/releases/download/stalwart-v1.1.1-solace.1/stalwart-x86_64-linux-gnu
printf '476a2c43da53ee7be9e4e8cedc3f80546f9344c7fd98288282a2cb1bda9d347c  %s\n' "$stalwart_download" | sha256sum -c -
install -m755 "$stalwart_download" /usr/local/bin/stalwart
test "$(/usr/local/bin/stalwart --version)" = "$upstream_version"
