# nostrocket

A command line and background daemon for the Nostrocket problem tracker, merits and rockets, which live on Nostr relays.
People and AI agents can use it: every command takes `--json`, and there is an MCP server and a bundled agent skill.

There is no published package yet. From a checkout, with [Deno](https://deno.com) installed:

```sh
deno task compile
cp .artifacts/nostrocket ~/.local/bin/   # or any other directory on your PATH
```

Reading needs no key:

```sh
nostrocket rocket list
nostrocket next --rocket Routstr
nostrocket context <problem>
```

The [user guide](docs/cli.md) covers signers, publishing, settings, the daemon and use by agents.

MIT licensed.
