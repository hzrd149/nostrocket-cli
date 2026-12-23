# Contributing

For developers and agents who change the code of `nostrocket`. To use the tool, read the [README](README.md) and the
[user guide](docs/cli.md).

[AGENTS.md](AGENTS.md) has the binding rules (`CLAUDE.md` is a link to it). Read it first. This page explains how to work
with them; if the two ever disagree, AGENTS.md is right.

## Setup

You need [Deno](https://deno.com); CI uses 2.9.8. `jq` is needed for the smoke test, and Nix only for the Nix package.
`nix develop` gives a shell with Deno.

```sh
deno install --frozen --entrypoint main.ts    # optional: fetch the locked dependencies now
deno task check
deno task test
```

## Run it from source

Never develop against your real profile. Point `NOSTROCKET_HOME` at a new directory first, and stop the daemon at the end:

```sh
export NOSTROCKET_HOME="$(mktemp -d)/home"
deno task cli status
deno task cli next --rocket Routstr --limit 3
deno task cli daemon stop
```

- The extra `/home` matters: `--profile <name>` uses a directory beside `NOSTROCKET_HOME`, so this keeps that one in the
  temporary directory too.
- Signers in such a directory are kept in its `signer.json`, never in your OS keychain.
- Unset `NOSTROCKET_KEY` if you have it set. A daemon keeps the key that it was started with.
- **A daemon keeps running the code it started with.** Run `deno task cli daemon restart` after every edit. The warning
  about old code compares commits only, so it does not notice uncommitted changes.
- `deno task cli daemon logs -f` follows the log, and `deno task cli daemon run` runs the daemon in the foreground.

Reading from the live relays is fine. Never publish a real event or connect a real signer. To try a write, use a dry run
with any public key, which needs no signer:

```sh
deno task cli problem create "Test" --as-root --dry-run --pubkey <hex or npub>
```

## Where a change belongs

```text
CLI command  ─┐
              ├─ RPC over a Unix socket ─ daemon: signer, relays, store ─ protocol library
MCP server   ─┘
```

| Path | What belongs there |
|---|---|
| `main.ts` | The root command and its global options |
| `src/commands/` | Parsing, one RPC call, rendering. No protocol rules |
| `src/mcp/` | The same methods as MCP tools. Another RPC client |
| `src/rpc/` | The method map, JSON-safe result types, error codes, client and connection |
| `src/daemon/` | Everything that needs the signer, relays or store, and every check that a client must not skip |
| `src/daemon/methods/` | The handlers behind the RPC methods |
| `src/protocol/` | Pure functions: events in, data or unsigned templates out. The clock comes in as a parameter |
| `src/secrets/` | Where the signer is stored |
| `src/testing/` | The in-process relay, throwaway keys, homes, and the checker of commands in texts. Not published |
| `src/release.ts`, `install.sh` | The releases on GitHub: names of their files, download, replacing the executable |
| `skills/`, `docs/cli.md` | What agents and people read |

If you wonder who may do something, or which revision is the current one, the answer belongs in `src/protocol/`, and the
daemon enforces it. AGENTS.md explains the decisions about trust, editors and tied revisions. Do not change them in
passing.

## Add a command

`problem comment` is a small write to copy from, and `problem comments` a small read. Work from the inside out:

1. **Protocol**, if there is a new rule or event: a pure function in `src/protocol/`, exported from `mod.ts`. For
   comments that is `buildWorkflowEvent` in `build.ts`.
2. **Method:** declare its params and result in the interface of its group in `src/rpc/methods.ts`, and new result types
   in `src/rpc/types.ts`. Params of a read extend `ReadOptions`, and its result gets `freshness` by itself: do not
   declare it. Params of a write extend `WriteOptions`, so that it has a dry run. Add `ConfirmOptions` if it needs
   `--yes`.
3. **Effect:** add it to `EFFECTS` in `src/rpc/effects.ts`. `none` reads, `settings` changes the signer or settings, and
   `signs(…)` publishes. For a write, say whether repeating it is `safe` or `check-first`, and which command shows if it
   arrived. The client uses this to refuse the wrong signer, and MCP to tell reads from writes.
4. **Contract:** add it to the list in `src/rpc/__tests__/contract.test.ts`. `deno task check` fails until steps 3 and 4
   are done; that test fails until step 5 is.
5. **Handler:** add it to the group in `src/daemon/methods/`. A new group also goes into `index.ts`, inside `writing(…)`
   if it publishes. Reads belong in a table of type `ReadHandlers`, which `index.ts` passes through `reading(…)` to add
   `freshness`, and use `Reader` from `src/daemon/resolve.ts`. Writes go through `Write` in `write.ts`, which asks the
   relays, does the dry run, asks for confirmation, signs and publishes. Do not sign or publish around it.
6. **Command:** build it in `src/commands/` with `readCommand` (`shared.ts`) or `writeCommand` and `runWrite`
   (`write-shared.ts`), and register it in its group or in `main.ts`. Print through `output`, so that `--json` works. Clean
   relay text with `line`, `block`, `fields` or `table`. Every write needs a description and an example in its help.
7. **MCP**, if agents need it: add the method to a tool in `src/mcp/tools.ts`. Prefer an existing tool, because every
   conversation pays for the list, and a test limits its size. If the daemon suggests your command in `next`, `check` or a
   hint, teach `src/mcp/terms.ts` to say it as a tool call.
8. **Tests, docs, changelog:** see below. Update `docs/cli.md` and `skills/nostrocket/SKILL.md` if users or agents should
   know about it. Tests check that the commands in both exist, with `src/testing/commands.ts`.

A new error code goes into `src/rpc/errors.ts`, the skill and the user guide. Throw `CliError` with a stable code and a
hint that says what to do next.

## Reactive style

The daemon is made of RxJS streams over the Applesauce store and relay pool. The project owner requires this, and
[AGENTS.md](AGENTS.md#reactive-style) has the full rules. In short:

- Derive state with operators. Do not keep a field in sync by hand.
- Express restarts, retries and time with operators, not with flags, poll loops or `setTimeout`.
- Subscribe only at the edges. Inner code returns observables.
- Look for an Applesauce loader or operator before you write one. A comment must give the reason for a handwritten one.
- Files, sockets, locks, and a single sign or publish stay plain imperative code.

## Tests

```sh
deno task test
deno test -A src/protocol/    # one directory or file
```

`deno task test` runs up to three CLI, daemon and MCP test files at once, then the remaining tests serially.
Use `DENO_JOBS=2` on a smaller machine or `DENO_JOBS=1` for a serial run. Passing test options also uses a
single serial invocation. Tests live in `__tests__/` beside the code.

- Tests never contact public relays. Use `TestRelay` from `src/testing/relay.ts` and keys from `testKey()`.
- Protocol rules are tested as pure functions, with a fixed clock.
- `TestHome` (`home.ts`) calls daemon methods without a process. `Person` (`people.ts`) adds a signer and helpers for
  writes, dry runs and expected failures.
- `Cli` (`cli.ts`) runs the real command in its own home. It is slow, so use it for exit codes, output and arguments.
- Relay content is hostile. Test what an outsider's event could do to a change in trust, claims or the ledger.
- Never put a secret in a snapshot or an error message.

## Before you commit

```sh
deno task check       # types, and that applesauce-* is the only Nostr library
deno lint
deno fmt              # leaves Markdown alone
deno task test
deno publish --dry-run --allow-dirty
```

Once everything is committed, `deno task release:check` runs all of them. It publishes nothing. If you changed how the
program starts, or what is bundled with it, also check the executable:

```sh
deno task compile
sh scripts/smoke-daemon.sh "$PWD/.artifacts/nostrocket" "$(jq -r .version deno.json)"
```

## Dependencies and Nix

- Only `applesauce-*` may be used for Nostr, in tests too.
- Deno ignores releases that are less than 24 hours old. Do not get around that; use an older version.
- Commit `deno.lock` with the change.

`nix/package.nix` pins a hash of the dependencies. When `deno.lock` changes, or `main.ts` reaches other packages than
before:

1. Set `denoDepsHash` to `lib.fakeHash`, so that a cached result cannot hide an old hash.
2. Run `nix build` and copy the hash after `got:`.
3. Run `nix flake check`. It builds the package and starts its daemon without network.

Nix only sees files that git tracks, so `git add` new ones first. A new file outside `src/` and `skills/` that the program
needs when it runs must be added in `flake.nix`, and to `publish.include` in `deno.json`.

## Changelog and commits

- Record what changes for users under `Unreleased` in [CHANGELOG.md](CHANGELOG.md), in the same commit: one short, plain
  sentence. Leave out internal work.
- One subject per commit. Start with a verb and say what it does, as in "Add the nostrocket Deno CLI". Explain the reason
  below if it is not obvious.
- Commit no keys, `.nostrocket.local.json` or build outputs.
- The version is in `deno.json` only. It is changed by hand when releasing.

## Release

The binaries are made by
[`.github/workflows/release.yml`](.github/workflows/release.yml), which runs when a version tag reaches
[GitHub](https://github.com/hzrd149/nostrocket-cli). `origin` may be a `nostr://` remote, so check where you push.

1. Set `version` in `deno.json`. In `CHANGELOG.md`, rename `## Unreleased` to `## <version>`; it becomes the release
   notes.
2. Commit, run `deno task release:check` and `nix flake check`, push `master` to GitHub, and wait for CI to pass. The
   release workflow does not repeat the tests.
3. Tag that commit `v<version>` and push the tag to GitHub.
4. The workflow refuses a tag that differs from `deno.json` or has no section in the changelog. It builds and smoke
   tests all four systems, and only then creates the release, so there is never one with files missing. It does not
   replace a release that exists: fix the problem and release a new version.
5. Check it with an older executable: `nostrocket update --check`, then `nostrocket update`.

The workflow does not publish to JSR. Only plain versions such as `0.2.0` can be released. The names of the files are in
`src/release.ts`; the workflow and `install.sh` repeat them, and `src/__tests__/release.test.ts` compares the three.
Installed versions look for these names, so do not change them.
