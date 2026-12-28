#!/usr/bin/env bash
# Rebuilds the vault from source and checks it is byte-for-byte the wasm in this repo.
# With --live, also checks it is what runs at the vault's testnet address.
# Run it on an Apple-silicon Mac, like the one v7 was built on: Rust gives different bytes on other systems.
# Needs Rust 1.81 (rustup installs it from rust-toolchain.toml) and the Stellar CLI 22.2.0.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
VAULT=CBRH7U4BJ4MPFKFEMCI3T6PNSQSOVEU2BCRUEJSGTO5XTMT3OEZ4U7VG
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
out="$(mktemp -d)"; trap 'rm -rf "$out"' EXIT
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
# Rust puts the path of each dependency's source in the wasm. Map yours to the one v7 was built with.
cd "$here/standby-vault"
RUSTFLAGS="--remap-path-prefix=$cargo_home=/Users/finisher/.cargo" CARGO_TARGET_DIR="$out/target" \
  cargo build --quiet --locked --target wasm32-unknown-unknown --release
stellar contract optimize --wasm "$out/target/wasm32-unknown-unknown/release/standby_vault.wasm" --wasm-out "$out/vault.wasm" >/dev/null
built="$(sha "$out/vault.wasm")"; repo="$(sha "$here/../wasm/standby_vault_v7.wasm")"
echo "built from source  $built"; echo "wasm in this repo  $repo"
[ "$built" = "$repo" ] || { echo "DIFFERENT"; exit 1; }
if [ "${1:-}" = "--live" ]; then
  stellar contract fetch --id "$VAULT" --network testnet --out-file "$out/live.wasm" >/dev/null
  live="$(sha "$out/live.wasm")"; echo "live on testnet    $live"
  [ "$built" = "$live" ] || { echo "DIFFERENT"; exit 1; }
fi
echo "MATCH"
