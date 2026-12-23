# @nostrocket/cli

## Unreleased

- Add the `nostrocket` command for reading Nostrocket problems, rockets and merits from Nostr relays.
- Add commands to create, revise, claim, solve and discuss problems, to request and vote on merits, and to publish rockets, products, auctions and addresses.
- Every command that publishes takes `--dry-run`, which shows the unsigned event and its relays.
- Add `nostrocket mcp`, an MCP server for AI agents that only reads unless started with `--allow-writes`.
- Add `nostrocket skill install` and `skill print` for a bundled agent skill that explains how to use the command.
- Set a project's default rocket, root problem and profile in `.nostrocket.json`, and your own in an untracked `.nostrocket.local.json`.
- Commands start a background daemon when needed and share its relay connections and event cache.
- Pass `--json` for stable, machine-readable output.
- Linux and macOS are supported on x64 and arm64.
