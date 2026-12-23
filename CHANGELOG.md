# @hzrd149/nostrocket-cli

## Unreleased

- `deno task test` runs independent integration tests in parallel for faster verification.

## 0.1.1

- Use `relay.ditto.pub` instead of `bignot.es` as a default relay.
- Run or build the CLI from a checkout with the `nostrocket` Deno permission set.
- Look up people's names on the lookup relays you published (kind 10086), or on more default ones if you have none.

## 0.1.0

First release of `nostrocket`, a command line for the Nostrocket problem tracker, merits and rockets on Nostr.

- Find work with `next` and `context`, in any rocket or, with `--here`, in the project of the repository you are in.
- See where a repository can be browsed and cloned, and which relays take its patches, in problem context.
- Browse, search and watch problems, rockets and merits without a key.
- See people's Nostr profile names beside their npubs.
- Inspect, refresh, checkpoint, back up, restore and clear a profile's event cache with `nostrocket cache`.
- Create, revise, claim, solve and review problems, and preview everything you publish with `--dry-run`.
- File problems under your project's backlog with `problem create --project-root`.
- Request and vote on merits, and publish rockets, products, auctions and addresses.
- Sign with a remote signer, a stored key or a key from the environment, with a separate profile for each identity.
- Use it from AI agents through `--json`, the MCP server `nostrocket mcp` or the skill that `nostrocket skill install` adds.
- Set a project's default rocket, root problem and profile in `.nostrocket.json`.
- Show dates in your system's format and time zone, with how long ago or how soon they are.
- Upgrade a compiled executable to the latest GitHub release with `nostrocket update`.
- Runs on Linux and macOS, on x64 and arm64; all tests run on Linux x64, and a few of them elsewhere.
