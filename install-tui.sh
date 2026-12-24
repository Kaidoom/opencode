#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
dest="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/kaidev-inference"
mkdir -p "$dest/tui"
bun build tui/shared.mjs --target=bun --format=esm --outfile="$dest/tui/shared.mjs"
install -m 644 tui.tsx "$dest/"
printf 'Installed Inference in %s\n' "$dest"
