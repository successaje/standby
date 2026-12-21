#!/usr/bin/env bash
# Runs Standby's tests against the real, unmodified Blend v2 contracts.
# Clones Blend at a pinned commit, adds the Standby vault as a dev-dependency of Blend's test-suites
# and drops in test_standby_spike.rs. Blend is MIT-licensed (Copyright (c) Blend).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BLEND_COMMIT=0bf9b74d22affa230554c0422d29936011c61e75
BLEND_SRC="${BLEND_SRC:-https://github.com/blend-capital/blend-contracts-v2.git}"
dir="$here/blend-contracts-v2"
if [ ! -d "$dir/.git" ]; then git clone --quiet "$BLEND_SRC" "$dir"; fi
git -C "$dir" checkout --quiet "$BLEND_COMMIT"
toml="$dir/test-suites/Cargo.toml"
grep -q '^standby-vault' "$toml" || printf '\n[dev-dependencies]\nstandby-vault = { path = "../../../contracts/standby-vault" }\n' >> "$toml"
cp "$here/test_standby_spike.rs" "$dir/test-suites/tests/"
# Blend's crates import each other's compiled wasm from ./target, so build those first (same as its Makefile).
( cd "$dir" && for c in pool-factory backstop pool; do
    cargo rustc --quiet --manifest-path=$c/Cargo.toml --crate-type=cdylib --target=wasm32-unknown-unknown --release
  done
  # test-suites imports from target/.../optimized; unoptimized release builds work for tests (no stellar CLI needed)
  mkdir -p target/wasm32-unknown-unknown/optimized
  cp target/wasm32-unknown-unknown/release/{pool_factory,backstop,pool}.wasm target/wasm32-unknown-unknown/optimized/ )
echo "Ready. Run:  cd blend-tests/blend-contracts-v2 && cargo test -p test-suites --test test_standby_spike -- --nocapture"
