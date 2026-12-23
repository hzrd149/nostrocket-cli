"""Rocket state model: map nostr events to a readable rocket state summary."""

from .client import ARCHIVE_RELAYS, first_tag, req_merged, tags


def rocket_summary_basic(ev):
    return {
        "name": (first_tag(ev, "d") or ["?"])[0],
        "creator_pubkey": ev["pubkey"],
        "tip_event_id": ev["id"],
        "tip_created_at": ev["created_at"],
        "mission": (first_tag(ev, "mission") or [""])[0],
        "ruleset": (first_tag(ev, "ruleset") or ["?"])[0],
    }


def rocket_coordinate(ev):
    return f"31108:{ev['pubkey']}:{first_tag(ev, 'd')[0] if first_tag(ev, 'd') else ''}"


def list_rockets(relays=None):
    """All kind 31108 events; newest revision per (pubkey, d) coordinate."""
    evs = req_merged({"kinds": [31108], "limit": 500}, relays)
    best = {}
    for ev in evs:
        d = first_tag(ev, "d")
        if not d:
            continue
        key = (ev["pubkey"], d[0])
        if key not in best or ev["created_at"] > best[key]["created_at"]:
            best[key] = ev
    return sorted(best.values(), key=lambda e: e["created_at"], reverse=True)


def find_rocket(ident, relays=None):
    """Resolve a rocket by d-name (case-insensitive) or creator pubkey hex."""
    for ev in list_rockets(relays):
        d = first_tag(ev, "d")
        name = d[0] if d else ""
        if ident.lower() == name.lower() or ident == ev["pubkey"] or ident in (ev["pubkey"][:12],):
            return ev
    return None


def fetch_ignition(ev, relays=None):
    ign = first_tag(ev, "ignition")
    if not ign or ign[0] == "this":
        return ev  # this event IS the ignition
    evs = req_merged({"kinds": [31108], "ids": [ign[0]]}, relays)
    return evs[0] if evs else None


def merit_summary(ev):
    """Aggregate merit tags: owner -> {merits, leadtime, requests}."""
    holders = {}
    for v in tags(ev).get("merit", []):
        if not v:
            continue
        parts = v[0].split(":")
        if len(parts) != 5:
            continue
        owner, amr, leadtime, lastupd, amount = parts
        try:
            amount, leadtime = int(amount), int(leadtime)
        except ValueError:
            continue
        h = holders.setdefault(owner, {"merits": 0, "votepower": 0, "requests": 0})
        h["merits"] += amount
        h["votepower"] += amount * leadtime
        h["requests"] += 1
    return holders


def state_summary(ev, relays=None, verbose=False):
    ign = fetch_ignition(ev, relays)
    problem_coord = (first_tag(ev, "problem") or (first_tag(ign, "problem") if ign else None))
    s = {
        "rocket": rocket_coordinate(ev),
        "name": (first_tag(ev, "d") or ["?"])[0],
        "creator_pubkey": ev["pubkey"],
        "tip_event_id": ev["id"],
        "tip_created_at": ev["created_at"],
        "ruleset": (first_tag(ev, "ruleset") or ["?"])[0],
        "ignition_event_id": (first_tag(ev, "ignition") or ["this"])[0],
        "parent_event_id": (first_tag(ev, "parent") or ["this"])[0],
        "mission": (first_tag(ev, "mission") or [""])[0],
        "bitcoin_block": (first_tag(ev, "bitcoin") or ["?"])[0],
        "problem_coordinate": problem_coord[0] if problem_coord else None,
        "problem_relay_hint": problem_coord[1] if problem_coord and len(problem_coord) > 1 else None,
        "maintainers": [v[0] for v in tags(ev).get("p", [])],
        "links": {v[1]: v[0] for v in tags(ev).get("link", []) if len(v) >= 2},
        "products": [v[0] for v in tags(ev).get("product", [])],
        "product_listings_kind1908": len(req_merged(
            {"kinds": [1908], "#a": [rocket_coordinate(ev)], "limit": 500}, relays)),
        "problem_tracker_events": len(req_merged(
            {"kinds": [31971], "#a": [rocket_coordinate(ev)], "limit": 500}, relays)),
        "merit_requests": len(req_merged(
            {"kinds": [1409], "#a": [rocket_coordinate(ev)], "limit": 500}, relays)),
        "merit_votes": len(req_merged(
            {"kinds": [1410], "#a": [rocket_coordinate(ev)], "limit": 500}, relays)),
        "merit_holders": merit_summary(ev),
        "total_merits": sum(h["merits"] for h in merit_summary(ev).values()),
        "total_votepower": sum(h["votepower"] for h in merit_summary(ev).values()),
        "payment_addresses": len(tags(ev).get("address", [])),
        "auctions_open": len(tags(ev).get("amr_auction", [])) + len(tags(ev).get("amr_sale", [])),
    }
    if verbose and ign:
        s["ignition_event"] = ign
    return s


def history(ev, relays=None):
    """All 31108 revisions of this MSB, walking the parent chain.

    Replaced events are dropped by most relays, so we query archive relays
    by ID and follow each event's `parent` tag back to the ignition.
    """
    relays = (relays or []) + [r for r in ARCHIVE_RELAYS if r not in (relays or [])]
    chain, seen = [], set()
    cur = ev
    while cur and cur["id"] not in seen:
        seen.add(cur["id"])
        chain.append(cur)
        parent = first_tag(cur, "parent")
        if not parent or parent[0] == "this" or parent[0] in seen:
            break
        found = req_merged({"kinds": [31108], "ids": [parent[0]]}, relays)
        cur = found[0] if found else None
    return sorted(chain, key=lambda e: e["created_at"])


def merit_requests(ev, relays=None):
    return req_merged({"kinds": [1409, 1602], "#a": [rocket_coordinate(ev)], "limit": 500}, relays)


def problem_tree(ev, relays=None):
    coord = first_tag(ev, "problem")
    root = coord[0] if coord else None
    if not root:
        return [], None
    allp = req_merged({"kinds": [31971], "limit": 500}, relays)
    # keep newest revision per origin coordinate, then filter to this tree
    # (grouped by origin coordinate per NIP-1971, not (pubkey, d))
    latest = {}
    for p in allp:
        origin = None
        for t in p.get("tags", []):
            if t[0] == "a" and len(t) >= 4 and t[3] == "origin":
                origin = t[1]
                break
        if not origin:
            d = first_tag(p, "d")
            origin = f"31971:{p['pubkey']}:{d[0] if d else ''}"
        if origin not in latest or p["created_at"] > latest[origin]["created_at"]:
            latest[origin] = p
    tree = [p for o, p in latest.items() if o == root or any(
        t[0] == "A" and t[1] == root for t in p.get("tags", []) if len(t) >= 2)]
    return tree, root
