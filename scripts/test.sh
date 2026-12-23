#!/bin/sh
set -eu

tests() {
  deno test -P=nostrocket "$@"
}

# Keep custom filters, reports and other test options on a single Deno invocation.
if [ "$#" -gt 0 ] || [ "${DENO_JOBS:-}" = 1 ]; then
  tests src/ "$@"
  exit
fi

# These suites have independent homes, sockets and relays. Limit concurrent
# modules even on large hosts: individual CLI tests also start subprocesses.
export DENO_JOBS="${DENO_JOBS:-3}"
tests --parallel src/commands/ src/daemon/ src/mcp/

# Deno workers share the OS environment. Run the rest serially, including
# tests that change signer, runtime-directory or keychain environment variables.
tests --ignore=src/commands/,src/daemon/,src/mcp/ src/
