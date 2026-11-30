#!/bin/sh
set -eu

STALWART_COMMIT=3adead91f3c87e7415b58c9ed8e6ec05a5dda521

git init /src
cd /src
git remote add origin https://github.com/stalwartlabs/stalwart.git
git fetch --depth 1 origin "$STALWART_COMMIT"
git checkout --detach FETCH_HEAD
git apply --check /build/stalwart-subject-search.patch
git apply /build/stalwart-subject-search.patch
cargo build --locked --release -p stalwart --no-default-features \
    --features 'sqlite postgres mysql rocks s3 redis keep azure nats enterprise'
install -Dm755 target/release/stalwart /output/stalwart
