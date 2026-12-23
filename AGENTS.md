# AGENTS.md

`nostrocket`: a Deno + Cliffy CLI with a background daemon for the Nostrocket problem tracker, merits and rockets.

## Rules

- Commit your work after making significant changes or finishing a feature. Keep unrelated changes out of the commit.
- Nostr libraries: `applesauce-*` only, tests included. Never import `nostr-tools`, NDK, Nostrify or `@napplet/sdk`, and never run `nak`. `scripts/check-imports.ts` enforces this.
- Dependencies obey Deno's default 24-hour minimum age. Do not set `minimumDependencyAge` or pass flags that bypass it; use an older version.
- Tests never publish to, or depend on, public relays. Use the in-process relay in `src/testing/relay.ts` and throwaway keys.
- Never run a real signer or publish a real event while developing. `--dry-run` against live relays is fine. Always set `NOSTROCKET_HOME` to a temporary directory, and stop the daemons you start.
- Secrets never appear in argv, logs, errors, RPC results or test snapshots.
- Relay content is untrusted: strip terminal control characters from human output.
- Do not remove `client.py`, `state.py`, `nostrocket-state` or `README.md`'s Python section without being told; they are the uncommitted prototype.

## Layout

- `main.ts` builds the root command. `src/commands/` parses, calls RPC and renders; it holds no protocol rules.
- `src/rpc/methods.ts` is the typed method map shared by CLI, daemon and MCP. `src/rpc/types.ts` holds JSON-safe DTOs.
- `src/daemon/` owns the signer, relay pool and store. Validation, authority and confirmation checks live here, so no client can skip them.
- `src/protocol/` is pure: events in, data or unsigned templates out. No I/O, clock or randomness except through parameters.
- `src/mcp/` is another RPC client.

## Reactive style

The daemon is a set of RxJS streams over the Applesauce store and relay pool, not a state machine. This is a design requirement from the project owner.

- Model changing things as observables (`config$`, `signer$`, `relays$`, `interest$`, `state$`) and derive everything else with operators. State that can be derived is never stored in a field and kept in sync by hand.
- State that must accumulate lives in one `scan` with a pure reducer, or in the event store. Share it with `shareReplay({ bufferSize: 1, refCount })` or `share`, not a mutable field plus a "changed" Subject.
- Express lifecycle with operators: `switchMap` to restart on change, `mergeMap` for one stream per relay, `concatMap`/`exhaustMap` to serialise work, `takeUntil` or unsubscribe to stop, `retry`/`repeat`/`timer`/`auditTime`/`timeout` for time. No hand-written wake, busy or closed flags, poll loops, promise lanes or `setTimeout` bookkeeping where an operator does it.
- Prefer Applesauce's own loaders, operators and pool/store observables to custom ones. Handwritten equivalents need a comment giving the reason, such as an upstream bug.
- Subscribe at the edges only: the RPC server, stdout, and the one daemon root subscription. Inner code returns observables. One-shot RPC reads use `firstValueFrom` with a timeout.
- Keep the protocol library as pure functions; streams call them through `map`.
- Subjects are for genuine imperative inputs only. No nested `subscribe`.
- Imperative code is right for OS edges (locks, sockets, spawning, files) and for a single publish or sign. Do not wrap those in streams for style. Clear, small pipelines beat clever ones.

## Protocol decisions

- **Trust in problem revisions:** never decide authority from tags on the event being judged. Start from the coordinate owner's own events, then extend trust to maintainers named by the owner's trusted revisions, and to ancestor owners. Only owner revisions change the maintainer list. Ignore untrusted events completely, including their `previous` links, so an outsider can neither take over nor hide a problem.
- When no owner event is held, a self-declared maintainer revision may be shown only with `verified: false`, and writes on top of it are refused.
- A rocket's `editor` list replaces those rules for its tree, except the root problem. Genesis (signed by the coordinate owner) always remains a candidate.
- Two heads tied on the newest timestamp are unresolved. Never pick one silently (no ID or arrival-order tie-break). Anyone who may revise the problem settles it with a merge revision: they name the candidate to build on, and the new event cites every tied head as `previous`. All other writes that depend on the head are refused, and the error names the settling command.

## Commands

    deno task cli --help
    deno task check
    deno task test
    deno fmt && deno lint
