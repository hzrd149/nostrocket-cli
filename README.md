# nostrocket CLI toolkit

Read live Nostrocket rocket state from nostr relays.

- CLI: `/home/user/.local/bin/nostrocket-state`
- Library: `/home/user/.local/lib/nostrocket/` (`client.py` relay transport via
  `nak`, always wrapped in `timeout`; `state.py` rocket-state model)
- Cache: `~/.cache/nostrocket-state/` (5-minute TTL; delete to force refresh)

## Commands
    nostrocket-state rockets [--json]                 # list live rockets
    nostrocket-state state --rocket NOSTROCKET [--json] [--ignition]
    nostrocket-state merits --rocket <name|pubkey> [--json]
    nostrocket-state problems --rocket <name|pubkey> [--json]
    nostrocket-state history --rocket <name|pubkey> [--json]
    # options: --relays w1,w2,... (default primal, bignot.es, nostrocket, routstr)

## Event model (github.com/nostrocket/NIPS)
- kind 31108 (replaceable): MSB state tip. Tags: `d` rocket name, `ruleset`,
  `ignition`, `parent`, `mission`, `problem` (root problem coordinate),
  `p` maintainers, `merit` (`owner:request_id:leadtime:last_update:amount`),
  `product`, `address`, `amr_auction`, `bitcoin`. Tip = newest event per
  coordinate. Votepower = merits x leadtime.
- kind 31971 (NIP-1971): problem tree; group revisions by origin coordinate
  (`a ... origin` tag), not (pubkey, d).
- kinds 1409/1410: merit requests/votes, tagged with the rocket coordinate
  (`a 31108:<pubkey>:<name>`); kind 1908 product listings likewise.
- Rockets found live: NOSTROCKET (creator d91191e3...) and Routstr
  (creator 4bf150c3...; routstr-* rockets are child rockets naming Routstr
  via a `carrier` a-tag).

## Known limits
- `history` walks the `parent` chain via archive relays (nos.lol, nostr.wine,
  relay.damus.io) because normal relays drop replaced events; chains break
  where archives have pruned.
- NOSTROCKET's tip carries no `problem` tag (problem statement lives in its
  ignition event, which is not retrievable) so `problems` returns empty there.
