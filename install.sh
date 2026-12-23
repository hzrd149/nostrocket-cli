#!/bin/sh
# Install nostrocket from a GitHub release, after comparing its checksum.
# NOSTROCKET_VERSION chooses a version such as 0.2.0 (default: the latest), NOSTROCKET_INSTALL_DIR the directory
# (default: ~/.local/bin).
set -eu

fail() {
  echo "error: $1" >&2
  exit 1
}

# A function, so that a script that arrives only in part does nothing.
main() {
  repo=https://github.com/hzrd149/nostrocket-cli
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "nostrocket needs Linux or macOS" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "there is no executable for $(uname -m)" ;;
  esac
  asset=nostrocket-$os-$arch
  if [ -n "${NOSTROCKET_VERSION:-}" ]; then
    base=$repo/releases/download/v${NOSTROCKET_VERSION#v}
  else
    # Resolved once, so that both files are from one release even if a new one appears meanwhile.
    latest=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$repo/releases/latest") || fail "cannot reach GitHub"
    case "$latest" in
      */releases/tag/v*) base=$repo/releases/download/${latest##*/} ;;
      *) fail "there is no release yet; see $repo for other ways to install" ;;
    esac
  fi

  dir=${NOSTROCKET_INSTALL_DIR:-$HOME/.local/bin}
  mkdir -p "$dir"
  # Beside the destination, so that a failure leaves an installed executable as it was.
  tmp=$(mktemp -d "$dir/.nostrocket-install.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS" || fail "cannot download the checksums"
  curl -fsSL "$base/$asset" -o "$tmp/$asset" || fail "cannot download $asset"
  grep " [ *]$asset\$" "$tmp/SHA256SUMS" >"$tmp/checksum" || fail "the release has no checksum of $asset"
  (
    cd "$tmp"
    if command -v sha256sum >/dev/null; then sha256sum -c checksum; else shasum -a 256 -c checksum; fi
  ) >&2 || fail "$asset does not match its checksum; nothing was installed"
  chmod 755 "$tmp/$asset"
  mv -f "$tmp/$asset" "$dir/nostrocket"
  echo "Installed $dir/nostrocket" >&2
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) echo "Add $dir to your PATH to run it by name." >&2 ;;
  esac
  echo "If its daemon is running, restart it with: nostrocket daemon restart" >&2
}

main
