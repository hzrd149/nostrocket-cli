# @nostrocket/cli

## Unreleased

- Add the `nostrocket` command for reading Nostrocket problems, rockets and merits from Nostr relays.
- Add commands to create, revise, claim, solve and discuss problems, to request and vote on merits, and to publish rockets, products, auctions and addresses.
- `context --rocket` shows the rocket you asked for beside the one that governs the tree, and says who names each repository.
- `rocket list --stats` shows how many problems of each rocket can be started, for how many of them code is known, and who shares its tree; `--active` keeps those with work.
- `context`, `rocket show` and `problem tree` name the other rockets around a problem and mark those nobody vouches for.
- Every command that publishes takes `--dry-run`, which shows the unsigned event and its relays.
- Add `nostrocket mcp`, an MCP server for AI agents that only reads unless started with `--allow-writes`.
- Add `nostrocket skill install` and `skill print` for a bundled agent skill that explains how to use the command.
- Set a project's default rocket, root problem and profile in `.nostrocket.json`, and your own in an untracked `.nostrocket.local.json`.
- Commands start a background daemon when needed and share its relay connections and event cache.
- Run `nostrocket discover --here` in a repository to find the rockets and problems that belong to it.
- Run `nostrocket next --here` in a repository to list only the problems of its project, or of a part of it with `--root`.
- `context --here` selects the project of the repository you are in.
- Matches by git remote say in `creatorLink` whether the rocket's creator is tied to whoever announced the repository.
- `next` takes `--search`, `--has-repo` and `--updated-since`, and says how many problems the filters left out.
- `next --explain` says why each problem ranks where it does and what to know before you choose it.
- `next --with-context` adds the problems above each one, its code and what you may do, in one short answer.
- `context` has `notes` on what to know before you work on a problem, such as that an outsider added it.
- `context` and `problem show` no longer cut descriptions of up to 20,000 characters, and name the command that shows all of a longer one.
- `context` uses the rocket in `.nostrocket.json` when you name none, and says so.
- A rocket that comes from `.nostrocket.json` or `--here` no longer decides between rockets with an equal right to a tree.
- The MCP tool `next_problems` takes the same filters, and `context` for what is around each problem.
- The MCP tools `next_problems` and `get_problem` take `here` for the project of the repository the agent works in.
- Pass `--json` for stable, machine-readable output.
- The JSON and MCP results of reads have a `freshness` field that says whether they are complete and which relays did not answer.
- With `--refresh`, a relay that does not answer again is reported even if it had answered before.
- A rocket without a problem tree fails with `ROCKET_HAS_NO_TREE` instead of `NOT_FOUND`.
- `rocket show` says when a rocket has no problem tree.
- A mistyped rocket name gets up to three similar names to check, with their creators.
- Errors name the command to run next where there is one.
- Linux and macOS are supported on x64 and arm64.
