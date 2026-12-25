#!/usr/bin/env bash
# Install or re-point the upstream-watch timer on this host.
#   upstream-watch/install.sh [<peons checkout>]   default: the checkout this script lives in
# Links ~/.local/share/upstream-watch/peons at the checkout, links the units into the user manager,
# and enables the timer. Safe to re-run; run it again after landing to point at ~/Code/joelhooks/peons.
set -euo pipefail
here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
checkout=$(readlink -f "${1:-$here/..}")
[ -f "$checkout/upstream-watch/sweep.ts" ] || { echo "install: $checkout has no upstream-watch/sweep.ts" >&2; exit 64; }
[ -d "$checkout/node_modules/effect" ] || { echo "install: run pnpm install in $checkout first" >&2; exit 69; }
mkdir -p "$HOME/.local/share/upstream-watch" "$HOME/.config/systemd/user" "$HOME/.local/state/upstream-watch"
ln -sfn "$checkout" "$HOME/.local/share/upstream-watch/peons"
for unit in upstream-watch.service upstream-watch.timer; do
  ln -sfn "$checkout/upstream-watch/systemd/$unit" "$HOME/.config/systemd/user/$unit"
done
# The CLI desks use to report what they took.
mkdir -p "$HOME/.local/bin"
ln -sfn "$HOME/.local/share/upstream-watch/peons/upstream-watch/upstream-watch" "$HOME/.local/bin/upstream-watch"
systemctl --user daemon-reload
systemctl --user enable --now upstream-watch.timer
systemctl --user list-timers upstream-watch.timer --no-pager
echo "install: upstream-watch runs from $checkout"
