"""nostrocket: read live Nostrocket rocket state from nostr relays.

Transport: shells out to the `nak` CLI (wrap every req in timeout, since
`nak req` streams forever). Relay concurrency capped at 2. Responses are
cached on disk with a short TTL so repeated agent calls are cheap.
"""

import json
import os
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

NAK = os.path.expanduser("~/.local/bin/nak")
CACHE_DIR = os.path.expanduser("~/.cache/nostrocket-state")
DEFAULT_RELAYS = [
    "wss://relay.primal.net",
    "wss://bignot.es",
    "wss://relay.nostrocket.org",
    "wss://relay.routstr.com",
]
MAX_PARALLEL = 2
CACHE_TTL = 300
# archive relays that keep replaced (historical) versions of events
ARCHIVE_RELAYS = ["wss://nos.lol", "wss://nostr.wine", "wss://relay.damus.io"]


def req(filter: dict, relays=None, timeout: int = 25):
    """Fetch events matching a nostr subscription filter from relays.

    Returns a dict relay_url -> list of events (missing relays omitted).
    Dedupes by event id, keeps newest-first per relay as delivered.
    """
    relays = relays or DEFAULT_RELAYS
    os.makedirs(CACHE_DIR, exist_ok=True)
    key = json.dumps([sorted(filter.items()), sorted(relays)], sort_keys=True)
    import hashlib

    cfile = os.path.join(CACHE_DIR, hashlib.sha256(key.encode()).hexdigest() + ".json")
    if os.path.exists(cfile) and time.time() - os.path.getmtime(cfile) < CACHE_TTL:
        with open(cfile) as f:
            return json.load(f)

    payload = json.dumps(filter, separators=(",", ":"))

    def run(relay):
        try:
            p = subprocess.run(
                ["timeout", str(timeout), NAK, "req", relay],
                input=payload, capture_output=True, text=True, timeout=timeout + 10,
            )
            events = []
            for line in p.stdout.splitlines():
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(ev, dict) and "id" in ev and "sig" in ev:
                    events.append(ev)
            return relay, events
        except Exception:
            return relay, []

    out = {}
    with ThreadPoolExecutor(max_workers=MAX_PARALLEL) as ex:
        for relay, events in ex.map(run, relays):
            if events:
                out[relay] = events
    try:
        with open(cfile, "w") as f:
            json.dump(out, f)
    except OSError:
        pass
    return out


def req_merged(filter: dict, relays=None, timeout: int = 25):
    """Fetch from relays and return a single newest-first deduped event list."""
    seen, merged = set(), []
    per_relay = req(filter, relays, timeout)
    allv = [ev for evs in per_relay.values() for ev in evs]
    for ev in sorted(allv, key=lambda e: e.get("created_at", 0), reverse=True):
        if ev["id"] not in seen:
            seen.add(ev["id"])
            merged.append(ev)
    return merged


def tags(ev) -> dict:
    t = {}
    for tag in ev.get("tags", []):
        if len(tag) >= 2:
            t.setdefault(tag[0], []).append(tag[1:])
    return t


def first_tag(ev, name):
    v = tags(ev).get(name)
    return v[0] if v else None
