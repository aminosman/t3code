#!/bin/zsh
# Cut a Roost release: bump the version, build the macOS app for Apple
# Silicon and for Intel, verify the artifacts, commit and tag, push,
# publish the GitHub release, and sign both zips into Tui's update feed —
# which is what actually delivers it to anyone (aminosman/t3code, assets
# Roost-<version>-arm64.* and Roost-<version>-x64.*).
#
# The Intel build is for the iMac (Nov 30 2026). It is signed into the feed
# as its own channel, `roost-x64`: every Tui older than that day reads
# `roost` with no arch check and would install an x64 zip found there.
#
# Roost does NOT update itself. Its inherited electron-updater hands off to
# Squirrel.Mac on macOS, which validates a download against the running
# bundle's designated requirement; Roost is ad-hoc signed, so that
# requirement is its cdhash and moves with every build, and the install
# always fails. The build is therefore cut with no update repository, which
# leaves that updater dormant ("no update feed is configured"), and Tui —
# which installed Roost and runs as a login agent anyway — carries the
# update: one Ed25519-signed appcast, an item per product, swapped the next
# time Roost is not running. See ~/Projects/tui/docs/auto-update.md.
#
#   scripts/release-roost.sh <version|patch|minor> [--notes "text"] [--dry-run]
#
# --dry-run builds and verifies but writes nothing: no version bump on
# disk is kept, no commit, no tag, no push, no release.
set -euo pipefail
cd "$(dirname "$0")/.."

REPO="aminosman/t3code"
REMOTE="fork"
DRY=0
NOTES=""
SPEC=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --notes) shift; NOTES="$1" ;;
    -h|--help) sed -n 2,12p "$0"; exit 0 ;;
    *) SPEC="$1" ;;
  esac
  shift
done
[ -n "$SPEC" ] || { echo "usage: $0 <version|patch|minor> [--notes text] [--dry-run]" >&2; exit 2; }

say() { printf '\033[1m[roost]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[roost]\033[0m %s\n' "$*" >&2; exit 1; }

# --- preconditions --------------------------------------------------------
[ "$(git branch --show-current)" = "main" ] || die "release from main (on $(git branch --show-current))"
if [ -n "$(git status --porcelain | grep -v '^?? .claude/worktrees/')" ]; then
  git status --short | grep -v '^?? .claude/worktrees/' >&2
  die "the tree is not clean"
fi
command -v gh >/dev/null || die "gh is not installed"
gh auth status >/dev/null 2>&1 || die "gh is not logged in"
CARGO_BIN="$(dirname "$(rustup which cargo 2>/dev/null || true)")"
[ -x "$CARGO_BIN/cargo" ] || die "cargo not found (rustup which cargo)"
export PATH="$CARGO_BIN:$PATH"
for t in aarch64-apple-darwin x86_64-apple-darwin; do
  rustup target list --installed | grep -q "$t" || die "rustup target add $t"
done
# Roost is signed with the Developer ID certificate Tui is signed with. An
# ad-hoc Roost is a new app to the keychain on every update, and asked for
# the login password at every first launch to read "t3code Safe Storage"
# (Oct 22 2026); a certificate's team ID survives the update.
MAC_IDENTITY="${ROOST_MAC_IDENTITY:-Amin Osman (42858ET9MX)}"
MAC_TEAM="${MAC_IDENTITY##*\(}"; MAC_TEAM="${MAC_TEAM%\)}"
security find-identity -v -p codesigning | grep -qF "Developer ID Application: $MAC_IDENTITY" \
  || die "no \"Developer ID Application: $MAC_IDENTITY\" in the keychain (ROOST_MAC_IDENTITY names another)"

# --- version ---------------------------------------------------------------
CURRENT="$(node -p "require('./apps/desktop/package.json').version")"
case "$SPEC" in
  patch) VERSION="$(node -p "const [a,b,c]='$CURRENT'.split('.').map(Number); [a,b,c+1].join('.')")" ;;
  minor) VERSION="$(node -p "const [a,b]='$CURRENT'.split('.').map(Number); [a,b+1,0].join('.')")" ;;
  *) VERSION="$SPEC" ;;
esac
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must be x.y.z (got $VERSION)"
# Roost's tags live in their own namespace: this checkout also carries
# upstream's `v*` tags, and T3 has shipped the same numbers (v0.0.40 is
# theirs, Sep 7 2026). Nothing reads the tag name — Tui's feed holds the
# full download URL and Ruru's installer asks for releases/latest.
TAG="roost-v$VERSION"
if git ls-remote --tags "$REMOTE" "refs/tags/$TAG" | grep -q "$TAG"; then die "$TAG already exists on $REMOTE"; fi
if gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then die "release $TAG already exists on $REPO"; fi
say "Roost $CURRENT → $VERSION ($TAG)$( [ $DRY = 1 ] && echo ', dry run')"

# Every package that carries the app version moves together.
PKGS=(apps/desktop/package.json apps/server/package.json apps/web/package.json)
for f in $PKGS; do
  node -e "
    const fs=require('fs'); const p='$f'; const j=JSON.parse(fs.readFileSync(p,'utf8'));
    if (j.version !== '$CURRENT') { console.error(p+' is at '+j.version+', not $CURRENT'); process.exit(1); }
    j.version='$VERSION'; fs.writeFileSync(p, JSON.stringify(j, null, 2)+'\n');"
done
vp fmt $PKGS >/dev/null 2>&1 || true

restore() { git checkout -q -- $PKGS 2>/dev/null || true; }
[ $DRY = 1 ] && trap restore EXIT

# --- build -----------------------------------------------------------------
OUT="release/roost-$VERSION"
rm -rf "$OUT"
ARCHES=(arm64 x64)
for ARCH in $ARCHES; do
  say "building Roost $VERSION for macOS $ARCH → $OUT"
  # The resource monitor is reused only when this arch's binary is already
  # built: the reuse switch fails outright on a target never compiled here.
  TRIPLE=$([ $ARCH = arm64 ] && echo aarch64-apple-darwin || echo x86_64-apple-darwin)
  REUSE="${T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR:-true}"
  [ -x "native/resource-monitor/target/$TRIPLE/release/t3-resource-monitor" ] || REUSE=false
  # No T3CODE_DESKTOP_UPDATE_REPOSITORY: with no publish config the build
  # carries no app-update.yml, and Roost's own updater stands down instead of
  # failing an install every hour.
  T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="$REUSE" \
  T3CODE_DESKTOP_PRODUCT_NAME=Roost \
  T3CODE_DESKTOP_MAC_IDENTITY="$MAC_IDENTITY" \
  T3CODE_DESKTOP_MAC_ICON_PNG=assets/roost/roost-macos-1024.png \
    node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch $ARCH --output-dir "$OUT"
done

# --- verify ----------------------------------------------------------------
# The zip is what Tui's updater downloads; the dmg is for a first install
# by hand. Blockmaps are published when the build makes them.
ASSETS=()
for ARCH in $ARCHES; do
  for a in "$OUT/Roost-$VERSION-$ARCH.zip" "$OUT/Roost-$VERSION-$ARCH.dmg"; do
    [ -s "$a" ] || die "missing artifact: $a"; ASSETS+=("$a")
  done
  for extra in "$OUT/Roost-$VERSION-$ARCH.zip.blockmap" "$OUT/Roost-$VERSION-$ARCH.dmg.blockmap"; do
    [ -s "$extra" ] && ASSETS+=("$extra")
  done
  TMP="$(mktemp -d)"; unzip -q "$OUT/Roost-$VERSION-$ARCH.zip" -d "$TMP"
  [ -d "$TMP/Roost.app" ] || die "the $ARCH zip does not hold Roost.app"
  BUILT="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$TMP/Roost.app/Contents/Info.plist")"
  [ "$BUILT" = "$VERSION" ] || die "the $ARCH app says $BUILT, not $VERSION"
  codesign --verify --deep "$TMP/Roost.app" 2>/dev/null || die "the $ARCH app's signature does not verify"
  # Read into a variable first: under pipefail, grep -q quitting early
  # SIGPIPEs codesign and fails the pipe even when the team matches.
  SIGNED_BY="$(codesign -dv "$TMP/Roost.app" 2>&1)"
  grep -qx "TeamIdentifier=$MAC_TEAM" <<<"$SIGNED_BY" || die "the $ARCH app is not signed by team $MAC_TEAM"
  # Each zip must hold the CPU its name says: the Intel Mac's updater
  # refuses a bundle it cannot run, but it should never be offered one.
  WANT=$([ $ARCH = arm64 ] && echo arm64 || echo x86_64)
  lipo "$TMP/Roost.app/Contents/MacOS/Roost" -verify_arch $WANT || die "the $ARCH app's binary is not $WANT"
  rm -rf "$TMP"
done
say "artifacts verified"
du -h $ASSETS | sed 's/^/  /'

if [ $DRY = 1 ]; then say "dry run: nothing committed, tagged, pushed or released"; exit 0; fi

# --- commit, tag, push, release -------------------------------------------
git add $PKGS
git commit -q -m "release: Roost $VERSION"
git tag -a "$TAG" -m "Roost $VERSION"
git push -q "$REMOTE" main "$TAG"
say "pushed main and $TAG to $REMOTE"

if [ -z "$NOTES" ]; then
  LAST="$(git describe --tags --abbrev=0 --match 'roost-v*' HEAD~1 2>/dev/null || true)"
  NOTES="Roost $VERSION: our build of the T3 Code fork (\`main\` @ $(git rev-parse --short HEAD))."$'\n\n'
  if [ -n "$LAST" ]; then
    NOTES+="$(git log --no-merges --format='- %s' "$LAST..HEAD~1" | grep -v '^- release:' | head -30)"$'\n\n'
  fi
  NOTES+="macOS arm64 and Intel (x64), signed with Developer ID (team $MAC_TEAM), not notarized. Same bundle id and \`~/.t3\` home as T3 Code. Tui installs this for you: it reads the shared update feed hourly and swaps Roost the next time it is not running."
fi
gh release create "$TAG" -R "$REPO" --title "Roost $VERSION" --notes "$NOTES" $ASSETS
say "released: https://github.com/$REPO/releases/tag/$TAG"

# --- into Tui's feed -------------------------------------------------------
# The release above is only a place to download from. What delivers it is
# the appcast: the zip signed with the update key, as one `roost` item
# beside Tui's own. The zip goes up first, always — a feed naming an asset
# that is not there yet fails verification on every machine that reads it
# in between, which is why this is the last step.
TUI_DIR="${TUI_DIR:-$HOME/Projects/tui}"
FEED_DIR="${TUI_FEED_DIR:-$HOME/Projects/tui-releases}"
if [ -d "$TUI_DIR" ] && [ -d "$FEED_DIR/.git" ]; then
  for ARCH in $ARCHES; do
    CHANNEL=$([ $ARCH = arm64 ] && echo roost || echo roost-x64)
    say "signing Roost $VERSION ($ARCH) into the update feed as $CHANNEL"
    swift run --package-path "$TUI_DIR" -c release tui release \
      --channel $CHANNEL --zip "$OUT/Roost-$VERSION-$ARCH.zip" --version "$VERSION" \
      --url "https://github.com/$REPO/releases/download/$TAG/Roost-$VERSION-$ARCH.zip" \
      --out "$FEED_DIR" | tail -4
  done
  git -C "$FEED_DIR" add appcast.xml feed.json
  git -C "$FEED_DIR" commit -q -m "Roost $VERSION"
  git -C "$FEED_DIR" push -q
  say "feed updated: every Tui takes this within the hour"
else
  die "no tui checkout at $TUI_DIR or no feed checkout at $FEED_DIR — the release is published but NOT in the feed, so nobody will be given it. Sign each zip in by hand (arm64 as roost, x64 as roost-x64):
  swift run --package-path <tui> -c release tui release --channel roost \\
    --zip $OUT/Roost-$VERSION-arm64.zip --version $VERSION \\
    --url https://github.com/$REPO/releases/download/$TAG/Roost-$VERSION-arm64.zip --out <feed>"
fi
