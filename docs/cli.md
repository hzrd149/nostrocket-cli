# nostrocket

`nostrocket` is a command line for the Nostrocket problem tracker, which lives on Nostr relays instead of on a server.
With it you find work, claim it, propose solutions, review those of others, and ask for a share in a project. AI agents
can use it too, through JSON output, an MCP server or a bundled skill.

- A **problem** is something worth solving. Problems form trees: big ones are split into smaller ones below them.
- A **rocket** is a project. It has a mission, a problem tree, a creator, and a ledger of **merits**, its shares.

Everything you publish is public, signed with your key, and cannot be reliably taken back.

## Install

This puts the executable of the latest [GitHub release](https://github.com/hzrd149/nostrocket-cli/releases) in `~/.local/bin`:

```sh
curl -fsSL https://github.com/hzrd149/nostrocket-cli/releases/latest/download/install.sh | sh
nostrocket status
```

Or compile it from a checkout of this repository, with [Deno](https://deno.com) installed (tested with 2.9.8):

```sh
deno task compile
cp .artifacts/nostrocket ~/.local/bin/   # or any other directory on your PATH
```

To try it without compiling, run `deno task cli` followed by the command, for example `deno task cli next`. With Nix,
`nix build` puts the program in `result/bin/`.

### Upgrade

`nostrocket update` replaces an executable by the one of the latest
[GitHub release](https://github.com/hzrd149/nostrocket-cli/releases).

```sh
nostrocket update --check     # only say whether there is a newer version
nostrocket update
nostrocket daemon restart     # for every profile whose daemon is running; it keeps the old code until then
nostrocket skill install      # if you installed the skill
```

It downloads the new executable beside the old one, compares it with the SHA-256 in the release, starts it once, and
only then puts it in place. If anything fails, the old one stays as it was. The checksum comes from the same release, so
it shows a damaged download, not that somebody took over the repository.

- It never replaces anything but a compiled `nostrocket`. In a checkout, or installed with Nix or `deno install`, it
  fails with `REFUSED` and says how to upgrade there. `--check` works everywhere.
- It never installs an older version.
- GitHub sees your IP address, as for any download, and nothing about your profile or keys.

With `--json`, `state` is `unreleased`, `current`, `available`, `updated`, or `ahead` if yours is newer than the latest
release. All of these exit with 0. `version` is the one that ran the command, `latest` the one of the release, and
`hint` says what to do next.

## Look around

Reading needs no key. The first command starts a background daemon and takes a few seconds while it asks the relays.

```sh
nostrocket rocket list --limit 3
nostrocket next --rocket Routstr --limit 3
```

```text
id        rocket   depth  solutions  comments  title
e50861d0  Routstr  4                 1         Users are unsure which actual inference providers to use
93fd45af  Routstr  4                           Fail-closed reviews — no review is read as rejection, so a fresh …
a9d9a5b2  Routstr  4                 1         Reasoning effort — a harness's effort reaches Tinfoil's enclave as …
3 of 32 shown; use --limit 0 for all
```

`next` lists what can be started now: problems without a proposed solution first, then the deepest in the tree, then
the oldest. It also says how many `rfm` problems it left out, which need a maintainer to open them. In JSON,
`unvouched` counts open children added by outsiders; they do not hold a problem up. From there:

```sh
nostrocket context e50861d0                       # everything you need to know before you start
nostrocket problem tree --rocket Routstr          # the whole tree
nostrocket problem search relay timeout           # look before you report a new problem
nostrocket watch --latest 20                      # what happened recently
```

Narrow it down, and learn more about each problem without opening it:

```sh
nostrocket next --rocket Routstr --search "relay timeout" --updated-since 30d
nostrocket next --rocket routstr-core --has-repo --explain
nostrocket next --here --with-context --json
```

- `--search` finds what `problem search` finds. `--has-repo` keeps problems for which `context` would list a repository.
  `--updated-since` goes by the last revision, `updatedAt`; comments and claims do not count. The filters add up, and
  the order stays the same. `total` counts what matches, and `filteredOut` what could be started but does not match.
- `--explain` adds `rank` to each problem: its `place`, and in `by` what puts it behind the one before it (`solutions`,
  `depth`, `age` or `id`). It also adds `notes`.
- `--with-context` adds a short form of what `context` says, and `notes`. What rows share is once in `context`: the
  rockets, the `repositories`, the problems above (`ancestors`) and what you may do (`you`). A row points there, in
  `above` by ID and in `repositories` by position from 0. No listed problem is claimed.

`notes` say what to know before you choose. When there are several problems, notes that hold for all of them are above
the list. A problem without a note has nothing known against it. `context` has the same `notes`, but for those that
another of its fields says already: `you`, `repositories`, `problem.review`, `problem.warnings` and
`children.unvouched`.

| Code | Meaning |
|---|---|
| `no-signer`, `cannot-claim` | You cannot claim it, and why |
| `added-by-outsider` | Nobody with a say over the tree is known to have added it, or a problem above it |
| `not-in-tree` | No known chain of parents leads to the top of its tree, so nobody there is known to stand behind it |
| `no-repository`, `doubtful-repository` | No code is known, or only somebody unproven says where it is |
| `solutions-waiting`, `solutions-declined` | Solutions were proposed, or a maintainer turned some down |
| `claims-expired` | Somebody claimed it, and the 24 hours ran out |
| `outsider-children` | Outsiders added problems below it, which do not split it |
| `rockets-compete` | Several rockets have an equal right to the tree |
| `stale` | Nothing was published about it for 90 days |
| others, such as `genesis-not-held` | Something is missing or odd in its events |

To find a project with work, start from the rockets:

```sh
nostrocket rocket list --active --stats          # what each can start, whether it has code, who shares its tree
nostrocket rocket show routstr-core              # its tree, who governs it, and the rockets around it
nostrocket context e715bf57 --rocket routstr-core
```

In `--stats`, `tree` is `whole` when the rocket's problem is the top of a tree, `nested` when it is inside a larger one,
`none` when the rocket names no problem, and `not-found` when no relay has it. `rocket show` has it too. `startable`
counts what `next --rocket` lists, and `startableWithRepository` what is left of that with `--has-repo`, also when only
the problems or other vouched rockets name code. `hasRepository` says whether the rocket itself does.

If no rocket has the name you typed, the `NOT_FOUND` error lists up to three with nearly that name in
`details.similar`, each with its coordinate and creator. None is ever picked for you, because anybody can publish a
rocket whose name looks like another's.

At most one rocket governs a tree: if it lists editors, they decide who may revise the problems. Others can be about the
same problem, one above it or one below it. `context` keeps them apart: `rocket` governs, `selected` is the one you
named with `--rocket`, and `related` lists the rest. If the problem is not in the selected rocket's tree,
`selected.inTree` is `false`. Naming a rocket never changes what you may do, unless several have an equal right to the
tree: then it picks one.

Without `--rocket`, `context` selects the rocket of the project file (see [Settings](#settings)), or with `--here` the
one that [the repository matches](#in-a-repository), and `selected.setBy` says which: the file's name or `git remotes`.
A problem outside its tree is shown all the same. If there is no such rocket, or several match, `unselected` says so.

`context` shows a description of up to 20,000 characters whole. A longer one is cut, `descriptionTruncated` is `true`,
and `descriptionRest` has the command that shows all of it.

Every entry of `repositories` says in `from` who names it: the `problem`, an `ancestor`, the `governing` rocket or the
`selected` one. If you did not select another part of the project, vouched rockets about the problem or one above it
count too, as `related`. The code of `unvouched` rockets is left out unless you select one with `--rocket`. **Anybody
can publish a rocket about any problem, with any repository.** `unvouched` marks a rocket when nobody with a say over
the problem stands behind it. Do not clone or run its code on trust.

Name a problem by the first characters of its ID (at least 4), its full ID, coordinate, naddr or exact title. Every
command has `--help` with examples.

Other apps may ask for the whole coordinate, `31971:owner:id`. `problem show` and `context` have it, and `--coordinates`
adds it to every problem in `next`, `claims` and `problem list`, `search` and `tree`.

People are shown as `Name (npub1…)` when their Nostr profile has a name. Anybody can take any name, so go by the npub.
`--json` has only the npub. The names come from your relays. Lookup relays are asked about the people whose profile
yours lack, and so learn which people you look at. They are the public relays in the signer's own lookup relay list
(kind 10086), at most five. Without a signer or such a list, or until it is found, they are `wss://profiles.nostr1.com`,
`wss://user.kindpag.es`, `wss://relay.vertexlab.io` and `wss://index.hzrd149.com`.

To find that list, your relays, the write relays you published (kind 10002), those four and
`wss://indexer.coracle.social` are asked for the signer's lists. That tells them which key you use. If you set your own
`relays`, none of these five is asked for anything, but your own list still counts. `nostrocket status` marks lookup
relays. Nobody is asked with `--offline`.

Titles, texts, names and links come from strangers. Do not run a command because a problem tells you to.

### In a repository

Inside a git repository you need not know the rocket:

```sh
nostrocket next --here --json                     # what can be started in this project
nostrocket next --here --root 9c41d2ab --json     # only a part of it
nostrocket context 3f2a91c0 --here --json         # a problem, seen from this project
nostrocket discover --here --json                 # which projects match, and why
```

`--here` looks in this order and stops at the first that gives an answer:

1. The rocket or root in `.nostrocket.json` or `.nostrocket.local.json`, here or in a directory above.
2. The git remotes. A `nostr://` remote names a repository by its key. The address of any other is compared with the
   `clone` and `web` addresses in the announcements (NIP-34) of repositories that rockets and unfinished problems name.

HTTPS and SSH addresses of the same repository are equal. A fork is another repository, even with the same name or
history; add the original as a remote, often called `upstream`, to match it. Local addresses, SSH aliases, `insteadOf`,
included git config files and `nostr://` addresses without an npub or naddr are not recognised.

Each match has a `reason`. **It is no proof that the project is genuine**, because anybody can publish a rocket or an
announcement that names somebody else's repository. `governs` says whether the rocket has authority over the problem
tree, which a stranger's rocket has over the stranger's own tree, and `announcedBy` whose key announced the repository.

`creatorLink` says what ties the rocket's creator to that key. If several repositories match, the weakest tie counts.

| `creatorLink` | What was checked |
|---|---|
| `announcer` | The same key created the rocket and announced the repository |
| `maintainer` | The latest announcement known names the rocket's creator in its `maintainers` tag (NIP-34) |
| `unproven` | Neither, or no rocket was found. This is common for genuine projects and no sign of a bad one |

None of these proves that a key has a say over the code: a stranger can announce the address of your repository and
create a rocket for it, and gets `announcer`. A tie only means that you need to know one of the two keys instead of
both. With `matched` `coordinate`, the remote itself names the announcer's key, so no
stranger can take that place. After a match by project file there is no `creatorLink`, because nothing was compared.

With one match `next` goes on, shows it in `here`, and has in `next` the `context` command that keeps it. With several
it fails with `AMBIGUOUS` and lists them in `details`, each with a `next` command that keeps your other options; with
none it fails with `NOT_FOUND`. `discover` and `context` succeed in all three cases. With `--root`, `next` lists only a
part of the project, and fails if that problem is not in it. Put the right rocket in `.nostrocket.json` to settle which
is meant.

The comparison happens on your computer. No relay is asked about your repository, git is not run, and user names,
passwords and queries in remote addresses are dropped when they are read.

## Set up a signer

To publish, the daemon needs a key to sign with. Choose one of three ways:

```sh
nostrocket signer login      # a signer app such as Amber: scan a QR code. The key stays in the app
nostrocket signer connect    # another remote signer: asks for its bunker:// address
nostrocket signer set-key    # a key stored on this computer: asks for the nsec. --generate makes a new one
```

Then `nostrocket signer status` shows who you are.

**Never give a key as an argument.** It would end up in your shell history and in the process list. The commands above
ask for it, and `signer connect` and `signer set-key` also read it from a pipe with `--stdin`.

A stored key or bunker session goes into the OS keychain if there is one and you use the default data directory;
otherwise into `signer.json`, which only your user can read but which is not encrypted.

For automation, set `NOSTROCKET_KEY` to an nsec, hex key, nbunksec or bunker address. It is never stored. A daemon keeps
the key it was started with, and signs only for commands that have the same variable set. If they differ, nothing is
signed and you get `CONFLICT`.

### Profiles

A profile is a separate identity with its own signer, settings, cache and daemon:

```sh
nostrocket --profile bot signer login
nostrocket --profile bot next
```

`--data-dir <dir>` and `NOSTROCKET_HOME` choose any other directory. It must be new, empty, or one that `nostrocket`
made.

## Work on a problem

The examples here were recorded on a test relay. Long IDs are shortened.

**1. Claim it.** A claim lasts 24 hours, and the earliest one wins.

```sh
nostrocket problem claim 1821b3df --dry-run    # shows the event; signs and publishes nothing
nostrocket problem claim 1821b3df
```

```text
published:   bdfdb33aecd3…
problem:     31971:968020fe…:1821b3dff41a…
status:      open
claim:       active
expires:     12/24/2026, 3:07 AM (in 23 hours)
accepted by: ws://127.0.0.1:38623/
next:        nostrocket problem solve 1821b3dff41a… --proof URL
```

Check `nostrocket context 1821b3df` before starting. A maintainer's acknowledgement gives a claim priority without
extending the 24 hours. Available work includes `open` and `patched` problems and those whose recorded claim has
ended. For `rfm`, comment and wait until a maintainer opens the problem.

**2. Talk about it, or split it.** Text can also come from `--file` or `--stdin`. Titles have at most 140 characters,
and paragraphs of a description 560; comments have no such limit.

```sh
nostrocket problem comment 1821b3df "The list is read from a file now."
nostrocket problem create "Relay list has no order" --parent 1821b3df --description "The fastest relay should be first."
```

Use plain text in comments. Paste image URLs directly and mention people with `nostr:npub…` or `nostr:nprofile…`.
Add `--reply EVENT` to target a claim, solution or comment on this problem.

**3. Propose the solution.** Use Markdown in problem descriptions, claims and solutions. Repeat `--proof` for each
HTTPS link to finished work. If there is no link, supply a description.

```sh
nostrocket problem solve 1821b3df --proof https://example.com/relays/pull/7
```

Publishing a solution leaves the problem status unchanged. A maintainer decides whether to accept it.
`nostrocket claims` lists your running claims. To give one up or withdraw your own proposed solution, use a
deletion request. A relay may retain a copy. These requests leave the problem revision unchanged.

```sh
nostrocket problem unclaim 1821b3df --dry-run
nostrocket problem withdraw 77ab01c9 --dry-run
```

Use the solution event ID from `problem show` for withdrawal. If you have several claims on one problem, specify
`--claim EVENT`. Omit `--dry-run` to publish.

## Maintain problems

You can revise problems you own, problems you are a maintainer of, and problems below ones you own. If the rocket has a
list of editors, only they can revise the problems below its top.

```sh
nostrocket watch --for-me                                  # what concerns you, as it happens
nostrocket problem list --mine --review                    # claims and solutions waiting for your decision
nostrocket problem list --mine --status rfm                # all your rfm problems, claimed or not
nostrocket problem ack-claim 1821b3df                      # approve the earliest claim
nostrocket problem accept 1821b3df                         # accept the solution; the problem is closed
nostrocket problem status 1821b3df open                    # reopen it
nostrocket problem maintainers add 1821b3df npub1…         # for this problem only, not those below it
```

```text
id        status  updated                   rocket  title                        note
1821b3df  open    12/23/2026 (2 hours ago)  Relays  The relay list is hardcoded  claimed by Ann (npub14kyc42w…) (until …); 1 solution
```

Check the linked work yourself before you accept it. To decline a solution, record it, give the problem back to whoever
claimed it, and say why. It is then shown as declined, and `--review` leaves it out:

```sh
nostrocket problem status 1821b3df patched --solution 93690609
nostrocket problem ack-claim 1821b3df --claim 77ab01c9     # keeps the claim for the rest of its 24 hours
nostrocket problem comment 1821b3df "It does not work without a network yet."
```

The first command prints the claims to choose from. Claimants date their claims themselves, so check that you name
the person who was really on it.

`nostrocket problem status 1821b3df open` instead of `ack-claim` declines the solution too, but ends the claim: anyone
may claim the problem then. Use it if the claim has run out, or if somebody else should have a go.

With `--expect <revision>` a change fails if somebody revised the
problem since you read it. If two revisions have the same time, the problem is `unresolved` until somebody who may
revise it picks one; `problem show` compares them and gives the commands.

## Merits

Merits are shares in a rocket. Whoever did the work asks for them, members vote, and the rocket's creator adds an
approved request to the ledger.

```sh
nostrocket merit request --rocket Relays --problem 1821b3df --merits 50000 --solution-url https://example.com/relays/pull/7
nostrocket merit list --rocket Relays --state pending
nostrocket merit vote ratify d73c38b0 --dry-run
nostrocket rocket apply-merit d73c38b0 --dry-run
nostrocket rocket merits Relays
```

Votes and everything that changes a rocket need `--yes`. Without it the command says what it would do and publishes
nothing. Approval takes more than half of all votepower in favour and less than 2% against.

**New rockets have no votepower.** Votepower is merits multiplied by their leadtime, and merits are issued with leadtime
0. `nostrocket` cannot change a leadtime. So in a new rocket nobody can vote, and requests stay `no-votepower`:

```text
error: The request is not approved: nobody in this rocket holds votepower. Votepower is merits times leadtime, and all
merits here have leadtime 0, as in every new rocket. This command cannot change a leadtime.
```

The creator can then issue merits without a vote. The reason is published with them, and it cannot be undone:

```sh
nostrocket rocket apply-merit d73c38b0 --override-votes --reason "Nobody has votepower yet" --yes
```

## AI agents

### MCP server

`nostrocket mcp` offers the tracker as tools. The agent starts it by itself. For Claude Code, the first line only reads:

```sh
claude mcp add nostrocket -- nostrocket mcp
claude mcp add nostrocket -- nostrocket mcp --allow-writes    # instead, to let it publish with your signer too
```

A separate identity is safer: add `--profile bot` at the end, after setting up that profile's signer. Tools never see
keys, signer setup or settings. To vote or issue merits, the agent has to pass on a code that belongs to exactly that
action, and is told to show you the summary first. The server cannot check that it really did, so keep your client's own
approval prompts on for these tools.

Use `list_claims` for claim history, `comment_on_problem` with `reply` for threaded discussion, and
`propose_solution` with a single HTTPS URL or a list in `proof`. For text-only solutions, provide `text` alone.
The write tools include `release_claim` and `withdraw_solution`. Use `dry_run` to preview the request.

### Skill

For agents that run commands, the skill explains the workflow, the rules and the errors:

```sh
nostrocket skill install                         # to ~/.claude/skills
nostrocket skill install --dir .claude/skills    # for one project
```

Run it again after an upgrade. A copy that you edited is kept unless you add `--force`.

## Scripts

With `--json` every command prints one JSON value on standard output; `watch` prints one per event. Warnings, progress
and errors are JSON on standard error. Put `--json` before a `--`, because everything after that is text.

```sh
nostrocket next --here --with-context --json
nostrocket context 3f2a91c0 --here --json
nostrocket watch --for-me --cursor inbox --once --timeout 10m --json
```

What a read prints begins with `freshness`: whether you can trust the answer, or that something is not in it.

```json
{"freshness":{"at":1798037265,"complete":true},"total":12}
{"freshness":{"at":1798037265,"complete":false,"gaps":{"wss://relay.example.com/":"failed"}},"total":9}
```

With `complete` true, every configured relay has answered everything, and nothing was left out. Otherwise something may
be missing or old, and the other fields say why. The same is on standard error as warnings, in words.

| Field | Meaning |
|---|---|
| `at` | When a relay last confirmed the data, in unix seconds. Without it, no relay was ever read to the end |
| `gaps` | Relays that may have more: `failed` (unreachable, silent or refusing everything), `loading` (no full answer yet), `refused` (refused a part) or `truncated` (has more than can be read) |
| `offline` | You asked for `--offline`, so no relay was contacted for this |
| `cacheFull` | The cache is full, so events were left out |
| `outdated` | The rocket has a newer state, which is too large to read |

After `failed` or `loading`, `--refresh` asks the relays again and waits for them.

`--cursor` remembers the position, so the next run continues where this one stopped. The cursors of the MCP server's
`wait_for_events` may repeat some events after that server restarts; go by their `id`. An event with `changedUnknown`
changed a problem or rocket whose earlier version no relay has, so nobody can tell what changed.

Exit codes: 0 done, 1 the command failed and standard error has the reason, 2 the command line was wrong, 3 `watch
--timeout` was listening and nothing happened, which is no error. When the relays or the daemon could not be reached it
exits with 1 instead, because something may have happened.

An error looks like this. Act on `code`, not on the message. `hint` says what to do next, with the command if there is
one:

```json
{"error":{"code":"NO_SIGNER","message":"No signer is configured","hint":"Run `nostrocket signer login` (remote signer app), …"}}
```

| Code | Meaning |
|---|---|
| `BAD_REQUEST`, `INVALID_TRANSITION` | The request makes no sense, or the problem's status does not allow it |
| `NOT_FOUND`, `AMBIGUOUS` | Nothing matches (the message names relays that did not answer and may have it, `details.similar` rockets with nearly that name), or several things do (listed in `details`) |
| `ROCKET_HAS_NO_TREE` | The rocket exists but names no problem, so there is no tree to list. Another spelling will not help: pick another rocket, or use `--all-trees` |
| `NO_SIGNER`, `NOT_READY`, `SIGNER_EXISTS` | No signer yet, it is still connecting, or there is one already |
| `PERMISSION`, `CONFIRM_REQUIRED` | Your key may not do this, or it needs `--yes` |
| `CONFLICT` | Something changed, somebody else holds it, or another key would sign. Read again, then decide |
| `RELAYS_UNAVAILABLE` | Too few relays answered. This is not the same as an empty result |
| `GITHUB_UNAVAILABLE` | `update` could not reach GitHub, or GitHub wants you to wait. Nothing was changed |
| `REFUSED` | A relay, the signer or a rule said no; trying again will not help. A rocket is not changed while its daemon cannot save events: make room on the disk first |
| `TIMEOUT`, `DAEMON_UNAVAILABLE` | No answer in time, or no daemon |
| `UNCERTAIN` | It may have been published |
| `UNKNOWN_METHOD`, `INTERNAL` | The daemon is an older version (restart it), or this is a bug |

A warning that something was "published, but not saved in the local cache" is no failure: do not publish it again.

When a publish goes wrong, `details.outcome` says how far it got:

- `not-published`: nothing went out.
- `uncertain`: nobody knows. If `details.retry` is `safe`, run the same command again. If it is `check-first`, run
  `details.check` first, or you may publish twice.
- `elsewhere`: published, but on none of your configured relays. Do not repeat it.
- `superseded`: published, but another change made at the same time counts instead. Repeat yours only if
  `details.reapply` is true and you still want it.
- `unresolved`: published at the same second as another revision, so neither counts. Pick one with the `settle` command
  of an entry in `details.candidates`.

## Settings

```sh
nostrocket config get
nostrocket config set extra-relays wss://relay.example.com    # in addition to the others
nostrocket config set relays wss://a.example.com wss://b.example.com    # instead of the defaults
nostrocket config unset relays
```

`allow-hosts` lists local or private hosts that may be contacted when somebody's event names them as a relay. Without it
they are refused.

A `.nostrocket.json` in a project's directory sets defaults for commands run there or below:

```json
{ "rocket": "Routstr", "profile": "work" }
```

It can set `rocket`, `root` (a problem to stay below) and `profile`, and nothing else. `--all-trees` ignores the rocket
and root. Since the file may come with somebody else's repository, it never decides who signs, nor which of several
rockets with an equal right to a tree speaks for it; neither does `--here`. Name one with `--rocket` for that. A profile
chosen only by the file is good for reading; to publish or change the signer, name it with `--profile`. When a write
takes its rocket from the file, a warning shows which one.

For settings of your own, put a `.nostrocket.local.json` beside it, or use it alone, and keep it out of git:

```sh
echo .nostrocket.local.json >> .gitignore          # for everybody who works on the project
echo .nostrocket.local.json >> .git/info/exclude   # or only for you
```

It takes the same settings and goes over the shared file one by one, except that its `rocket` also replaces the shared
`root`. Only the nearest directory that has either file counts. It does not decide who signs either, because a
repository can contain one.

## The daemon

The daemon keeps the signer, the relay connections and a cache. It starts by itself, is shared by all commands of a
profile, and runs until you stop it.

```sh
nostrocket status             # signer, relays and cache
nostrocket daemon logs -f     # what it is doing
nostrocket daemon restart     # after an upgrade
nostrocket daemon stop
```

Its files are in `~/.local/share/nostrocket`, or `nostrocket-<name>` beside it for a profile: `config.json`,
`signer.json` (or a pointer to the keychain), `events.db` (the cache), `cursors/`, `daemon.log`, and the daemon's
socket, lock and pid. With the daemon stopped you can delete `events.db*`; it is filled again from the relays.

## Limits to know about

- **Change a rocket from one session at a time.** A ledger is a single event that every change replaces. Two sessions of
  the creator that publish at nearly the same moment can lose one of the changes. That is usually noticed and reported,
  but it can go unnoticed when relays give no live updates.
- **Ledger changes need every relay.** Every configured relay, and up to five from the creator's own relay list, must
  answer before the ledger is changed. One dead relay blocks it until you remove it from your settings or your list.
- **`--allow-missing-relays` is risky.** `rocket edit` and `rocket editors` can go on without a relay that does not
  answer. If only that relay has a newer state, your change overwrites it, merits included.
- **Votes can be flooded.** Someone with votepower can stall approvals by publishing very many votes. Nothing is lost,
  but the request cannot be issued meanwhile.
- **Relays can leave things out.** A relay that silently shortens its answers can hide votes or rocket states, and any
  relay can withhold events. Use several relays that you trust.
- **Claim dates are not proof.** The author of a claim sets its date, so it can be backdated to look earlier.
- **Not fully tested yet:** the QR code login with a real signer app, and the OS keychain. On macOS and ARM only a smoke
  test and one tracker workflow run.
