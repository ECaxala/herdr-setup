#!/bin/sh
# Install the DEVandro-light layout (or, with --full, the DEVandro cockpit),
# its mods and themes into a Herdr home.
# Run from a clone of this repo (not from ~/.config/herdr-app itself).
#
#   ./install.sh            copy the DEVandro-light layout, mods and themes; skip anything that exists
#   ./install.sh --full     also install the DEVandro cockpit layout and check for its extra mods (README, "Cockpit tools")
#   ./install.sh --keys     also install keys.json (existing one is backed up)
#   ./install.sh --files    turn on the Files panel (file explorer, button in the tab bar) without asking
#   ./install.sh --no-files leave the Files panel as it is without asking
#   ./install.sh --dry-run  show what would happen, change nothing
#
# Also copies bin/herdr-worktree to ~/.local/bin (HERDR_BIN_DIR picks another).
#
# Local only: no network calls, nothing is ever overwritten except keys.json
# (and only with --keys, after a timestamped backup).

set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
HOME_DIR=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
LAYOUT=DEVandro-light
COCKPIT_MODS="gitview"
GITVIEW_INSTALL="https://raw.githubusercontent.com/ECaxala/herdr-gitview/main/install.sh"
MODS="my-spaces my-agents worktree-new worktree-new-claude worktree-open"
BIN_DIR=${HERDR_BIN_DIR:-$HOME/.local/bin}

FULL=0
KEYS=0
DRY=0
FILES=ask
for arg in "$@"; do
  case $arg in
    --full) FULL=1; LAYOUT=DEVandro ;;
    --keys) KEYS=1 ;;
    --files) FILES=yes ;;
    --no-files) FILES=no ;;
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [ "$SRC" = "$(cd "$HOME_DIR" 2>/dev/null && pwd || true)" ]; then
  echo "This is already your Herdr home; clone the repo elsewhere first." >&2
  exit 1
fi
[ -d "$HOME_DIR" ] || { echo "Herdr home not found: $HOME_DIR (start Herdr once)." >&2; exit 1; }

run() { if [ "$DRY" = 1 ]; then echo "  would: $*"; else "$@"; fi; }

# copy_new <src> <dest>: copy a file or folder only if dest does not exist.
copy_new() {
  if [ -e "$2" ]; then
    echo "skip   $2 (exists)"
  else
    echo "copy   $2"
    run cp -R "$1" "$2"
  fi
}

echo "Installing into $HOME_DIR"
echo "Writes: layouts/$LAYOUT.json (+ DEVandro-light), mods/{$(echo $MODS | tr ' ' ,)}, themes/*.json"
echo "        $BIN_DIR/herdr-worktree"
[ "$KEYS" = 1 ] && echo "        keys.json (backed up first)"
echo

run mkdir -p "$HOME_DIR/layouts" "$HOME_DIR/mods" "$HOME_DIR/themes"

copy_new "$SRC/layouts/DEVandro-light.json" "$HOME_DIR/layouts/DEVandro-light.json"
[ "$FULL" = 1 ] && copy_new "$SRC/layouts/DEVandro.json" "$HOME_DIR/layouts/DEVandro.json"
for m in $MODS; do copy_new "$SRC/mods/$m" "$HOME_DIR/mods/$m"; done
for t in "$SRC"/themes/*.json; do copy_new "$t" "$HOME_DIR/themes/$(basename "$t")"; done
run mkdir -p "$BIN_DIR"
copy_new "$SRC/bin/herdr-worktree" "$BIN_DIR/herdr-worktree"

if [ "$KEYS" = 1 ]; then
  if [ -e "$HOME_DIR/keys.json" ]; then
    bak="$HOME_DIR/keys.json.bak-$(date +%Y%m%d-%H%M%S)"
    echo "backup $bak"
    run cp "$HOME_DIR/keys.json" "$bak"
  fi
  echo "copy   $HOME_DIR/keys.json"
  echo "note   ctrl-h/j/k/l now navigate tabs and spaces; the shell no longer gets them"
  run cp "$SRC/keys.json" "$HOME_DIR/keys.json"
fi

# The Files panel is a button in the tab bar, shown when "files" is in the
# shared "workspace.panels" list (shared.json). Herdr's welcome sets it on a
# fresh home; this does the same for an existing one, keeping other entries.
if [ "$FILES" = ask ]; then
  FILES=no
  if [ -t 0 ] && [ "$DRY" = 0 ]; then
    printf "\nTurn on the Files panel (file explorer, button in the tab bar)? [Y/n] "
    read -r ans || ans=n
    case $ans in n|N) ;; *) FILES=yes ;; esac
  fi
fi
if [ "$FILES" = yes ]; then
  if [ "$DRY" = 1 ]; then
    echo "  would: add \"files\" to workspace.panels in $HOME_DIR/shared.json"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -I - "$HOME_DIR/shared.json" <<'PY' && echo "files  Files panel on (restart Herdr if the tab bar button does not appear)"
import json, os, sys
path = sys.argv[1]
try:
    with open(path) as f:
        data = json.load(f)
except FileNotFoundError:
    data = {}
panels = data.get("workspace.panels") or []
if "files" not in panels:
    data["workspace.panels"] = panels + ["files"]
tmp = path + ".tmp.install"
with open(tmp, "w") as f:
    json.dump(data, f)
os.replace(tmp, path)
PY
  else
    echo "python3 not found: turn the Files panel on in Herdr's welcome (cmd-shift-p, Welcome)." >&2
  fi
fi

[ "$DRY" = 1 ] && { echo; echo "Dry run: nothing changed."; exit 0; }

if [ "$FULL" = 1 ] && [ "$DRY" = 0 ]; then
  echo
  for m in $COCKPIT_MODS; do
    [ -d "$HOME_DIR/mods/$m" ] || echo "missing mods/$m: the cockpit panel stays empty until you add it (see the README)"
  done
  if [ ! -d "$HOME_DIR/mods/gitview" ]; then
    echo "gitview is not installed. Its installer (my fork, from $GITVIEW_INSTALL)"
    echo "downloads a release bundle and installs it into $HOME_DIR."
    printf "Run it now? [y/N] "
    read -r ans || ans=n
    case $ans in
      y|Y) curl -fsSL "$GITVIEW_INSTALL" | sh -s -- --app || echo "gitview install failed; install it later (README, Cockpit tools)." >&2 ;;
      *) echo "skipped; install it later (README, Cockpit tools)." ;;
    esac
  fi
fi

echo
if command -v herdr-app >/dev/null 2>&1; then
  for m in $MODS; do
    herdr-app check "$HOME_DIR/mods/$m" || { echo "check failed for $m; not switching layout." >&2; exit 1; }
  done
  herdr-app do layout.switch --name "$LAYOUT"
  echo "Done. Switch back with ctrl-shift-l; reset with ctrl-alt-shift-escape."
else
  echo "herdr-app not on PATH: copied only. Run the checks and layout.switch yourself."
fi
