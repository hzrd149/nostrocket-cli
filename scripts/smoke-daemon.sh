#!/bin/sh
# Check that a packaged nostrocket starts its own daemon and that later commands reuse it.
# Usage: smoke-daemon.sh <nostrocket executable> <expected version>. Needs jq; contacts no relay.
set -eu
bin=$1
version=$2
home=$(mktemp -d)
export NOSTROCKET_HOME="$home/data" NOSTROCKET_KEY="" NO_COLOR=1
cleanup() {
  code=$?
  if [ "$code" -ne 0 ] && [ -f "$NOSTROCKET_HOME/daemon.log" ]; then cat "$NOSTROCKET_HOME/daemon.log" >&2; fi
  "$bin" daemon stop >/dev/null 2>&1 || true
  rm -rf "$home"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

"$bin" --version | grep -Fw "$version"
"$bin" skill print | grep -q '^name: nostrocket'
hello='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
printf '%s\n' "$hello" | "$bin" mcp | jq -e --arg version "$version" '.result.serverInfo.version == $version'
"$bin" daemon status --json | jq -e '.running == false'
first=$("$bin" status --json)
second=$("$bin" status --json --no-autostart)
printf '%s\n%s\n' "$first" "$second" | jq -es --arg version "$version" \
  '.[0].pid == .[1].pid and all(.[]; .version == $version)'
if grep Download "$NOSTROCKET_HOME/daemon.log"; then
  echo "The packaged daemon fetched dependencies" >&2
  exit 1
fi
"$bin" daemon stop --json | jq -e '.stopped'
"$bin" daemon status --json | jq -e '.running == false'
