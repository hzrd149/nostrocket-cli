import { expect } from "@std/expect";
import {
  assertLedgerPreserved,
  buildAuction,
  buildLedgerAdd,
  buildMeritRequest,
  buildMeritVote,
  buildPaymentAddress,
  buildProduct,
  buildRocketCreate,
  buildRocketEdit,
  MAX_EVENT_LENGTH,
  type NostrEvent,
  parseAuction,
  parseMeritRequest,
  parsePaymentAddress,
  parseProduct,
  parseRocket,
  type Rocket,
  selectRockets,
  tallyVotes,
  type VoteDirection,
  votepower,
} from "../mod.ts";
import { isBitcoinAddress } from "../commerce.ts";
import { event, expectCode, hex, OUTSIDER, OWNER, problem, rocketEvent, ROOT_OWNER, sign } from "./helpers.ts";

const lot = (owner: string, request: string, leadtime: number | string, merits: number | string) => [
  "merit",
  `${owner}:${request}:${leadtime}:0:${merits}`,
];
const ALICE = hex("1");
const BOB = hex("2");
const CAROL = hex("3");
const POWERED = [lot(ALICE, hex("a"), 2, 49), lot(BOB, hex("b"), 1, 98), lot(CAROL, hex("c"), 1, 4), ["mystery", "x"]];
const rocketWith = (extra: string[][]): Rocket => parseRocket(rocketEvent("R", { extra }))!;
const request = (rocket: Rocket, merits = 10) =>
  parseMeritRequest(sign(
    buildMeritRequest({ rocket: rocket.coordinate, problemText: "Did it", merits, createdAt: 50 }),
    OUTSIDER,
  ))!;
const vote = (rocket: Rocket, target: ReturnType<typeof request>, by: string, way: VoteDirection, at = 60) => {
  expect(target.rocket).toBe(rocket.coordinate);
  return sign(buildMeritVote(target, way, at), by);
};

Deno.test("rocket: newest state per creator and name; ties keep the lowest ID", () => {
  const old = rocketEvent("R", { at: 1 });
  const left = rocketEvent("R", { at: 9 });
  const right = rocketEvent("R", { at: 9 });
  const impostor = rocketEvent("R", { by: OUTSIDER, at: 99 });
  const heads = selectRockets([right, old, impostor, left]);
  expect(heads.size).toBe(2);
  expect(heads.get(`31108:${ROOT_OWNER}:R`)!.id).toBe(left.id);
});

Deno.test("rocket: hostile tags are dropped, not trusted", () => {
  const rocket = rocketWith([
    ["p", "nope", "", "editor"],
    ["link", "javascript:alert(1)", "x"],
    ["link", "https://ok.example", "Site"],
    ["image", "http://plain.example/a.png"],
    lot(ALICE, hex("a"), "1e3", 1),
    lot(ALICE, hex("b"), 0, "99999999999999999999"),
    lot(ALICE, hex("c"), 0, 5),
  ]);
  expect([rocket.editors, rocket.image, rocket.malformedMerits, rocket.issuedMerits]).toEqual([[], undefined, 2, 5n]);
  expect(rocket.links).toEqual([{ url: "https://ok.example", label: "Site" }]);
});

Deno.test("rocket: create, then edit without touching anything else", () => {
  const input = { pubkey: OWNER, name: "New", mission: "Go", createdAt: 10, editors: [ALICE] };
  const first = parseRocket(sign(buildRocketCreate(input), OWNER))!;
  expect(first).toMatchObject({ mission: "Go", editors: [ALICE], ignitionId: first.id });
  expect(first.parentId).toBeUndefined();
  expectCode("CONFLICT", () => buildRocketCreate({ ...input, existing: first }));
  expectCode("BAD_REQUEST", () => buildRocketCreate({ ...input, mission: "x".repeat(140) }));

  const next = buildRocketEdit(first, OWNER, { mission: "Further" }, 11);
  expect(next.tags).toEqual(
    first.event.tags.map((tag) =>
      tag[0] === "mission" ? ["mission", "Further"] : tag[1] === "this" ? [tag[0], first.id] : tag
    ),
  );
  const third = buildRocketEdit(parseRocket(sign(next, OWNER))!, OWNER, { editors: [] }, 12);
  expect(third.tags.find((tag) => tag[0] === "ignition")).toEqual(["ignition", first.id]);
  expect(third.tags.some((tag) => tag[0] === "p")).toBe(false);
  expectCode("PERMISSION", () => buildRocketEdit(first, OUTSIDER, {}, 11));
  expectCode("CONFLICT", () => buildRocketEdit(first, OWNER, {}, 10));
});

Deno.test("ledger: no edit may drop, change, reorder or add protected tags", () => {
  const { event: before } = rocketWith([...POWERED, ["bloom", "32", "[1]"], ["sats", "x:1:2"]]);
  const protectedAt = before.tags.findIndex((tag) => tag[0] === "merit");
  const tamper = (change: (tags: string[][]) => void) => {
    const tags = structuredClone(before.tags);
    change(tags);
    return () => assertLedgerPreserved(before, { ...before, tags });
  };
  for (let at = protectedAt; at < before.tags.length; at++) {
    expectCode("REFUSED", tamper((tags) => tags.splice(at, 1)));
    expectCode("REFUSED", tamper((tags) => tags[at]![1] += "0"));
    expectCode("REFUSED", tamper((tags) => tags[at]!.push("")));
  }
  expectCode("REFUSED", tamper((tags) => tags.push(lot(OUTSIDER, hex("9"), 0, 1))));
  expectCode("REFUSED", tamper((tags) => tags.push(tags[protectedAt]!)));
  expectCode("REFUSED", tamper((tags) => tags.splice(protectedAt, 0, tags.splice(protectedAt + 1, 1)[0]!)));
  expectCode("REFUSED", tamper((tags) => tags[0]![1] = "Renamed"));
  expectCode("REFUSED", () => assertLedgerPreserved(before, { ...before, content: "x" }));
  const duplicate = lot(OUTSIDER, hex("a"), 0, 1);
  expectCode("REFUSED", () => {
    assertLedgerPreserved(before, { ...before, tags: [...before.tags, duplicate] }, [duplicate]);
  });
  tamper((tags) => tags.find((tag) => tag[0] === "mission")![1] = "New")();
});

Deno.test("votes: power is merits times leadtime, without losing precision", () => {
  const big = Number.MAX_SAFE_INTEGER;
  const rocket = rocketWith([lot(ALICE, hex("a"), big, big), lot(ALICE, hex("b"), 1, 1)]);
  expect(votepower(rocket).get(ALICE)).toBe(BigInt(big) * BigInt(big) + 1n);
});

Deno.test("votes: more than half ratifies, 2% blocks, the latest vote counts", () => {
  // Alice 98, Bob 98, Carol 4: total 200.
  const rocket = rocketWith(POWERED);
  const target = request(rocket);
  const tally = (...votes: NostrEvent[]) => tallyVotes(rocket, target.id, votes);
  const yes = (by: string, at?: number) => vote(rocket, target, by, "ratify", at);
  const no = (by: string, at?: number) => vote(rocket, target, by, "blackball", at);
  expect(tally().outcome).toBe("pending");
  expect(tally(yes(ALICE)).outcome).toBe("pending");
  expect(tally(yes(ALICE), yes(CAROL))).toMatchObject({ approved: true, ratify: 102n, total: 200n });
  expect(tally(yes(ALICE), yes(BOB), no(CAROL)).outcome).toBe("blocked"); // Exactly 2%.
  expect(tally(yes(ALICE), yes(BOB), no(CAROL, 60), yes(CAROL, 61)).outcome).toBe("approved");
  expect(tally(yes(ALICE), yes(ALICE, 61)).ratify).toBe(98n);
  const stranger = tally(yes(OUTSIDER));
  expect([stranger.ratify, stranger.votes.length]).toEqual([0n, 1]);
  const elsewhere = { ...yes(BOB), tags: yes(BOB).tags.map((tag) => tag[0] === "a" ? ["a", `31108:${OWNER}:R`] : tag) };
  expect(tally(yes(ALICE), elsewhere).votes).toHaveLength(1);
});

Deno.test("votes: with no votepower nothing can be approved", () => {
  const rocket = rocketWith([lot(ALICE, hex("a"), 0, 500)]);
  const target = request(rocket);
  expect(tallyVotes(rocket, target.id, [vote(rocket, target, ALICE, "ratify")])).toMatchObject({
    total: 0n,
    approved: false,
    outcome: "no-votepower",
  });
  const input = { rocket, request: target, votes: [], pubkey: ROOT_OWNER, createdAt: 100 };
  expect(expectCode("REFUSED", () => buildLedgerAdd(input)).message).toContain("nobody in this rocket holds votepower");
  expectCode("BAD_REQUEST", () => buildLedgerAdd({ ...input, override: { reason: " " } }));
  const { template } = buildLedgerAdd({ ...input, override: { reason: "Agreed in chat" } });
  const proof = JSON.parse(template.tags.at(-1)![1]!);
  expect(proof.content).toContain("Agreed in chat");
});

Deno.test("ledger: an approved request is added with its proof", () => {
  const rocket = rocketWith(POWERED);
  const target = request(rocket);
  const votes = [vote(rocket, target, ALICE, "ratify"), vote(rocket, target, BOB, "ratify")];
  const input = { rocket, request: target, votes, pubkey: ROOT_OWNER, createdAt: 100 };
  const { template, tally } = buildLedgerAdd({ ...input, bitcoin: { height: 900000, hash: hex("0") } });
  expect(tally.approved).toBe(true);
  const [merit, [name, json]] = template.tags.slice(-2) as [string[], string[]];
  expect(merit).toEqual(["merit", `${OUTSIDER}:${target.id}:0:0:10`]);
  expect(name).toBe("proof_full");
  const proof = JSON.parse(json!);
  expect(proof).toMatchObject({ kind: 1411, pubkey: ROOT_OWNER });
  expect("sig" in proof || "id" in proof).toBe(false);
  expect(JSON.parse(proof.tags[0][1])).toEqual(target.event);
  expect(proof.tags.filter((tag: string[]) => tag[0] === "vote")).toHaveLength(2);

  const after = parseRocket(sign(template, ROOT_OWNER))!;
  expect(after.merits).toHaveLength(4);
  expect(after.event.tags.filter((tag) => tag[0] === "mystery")).toHaveLength(1);
  expectCode("CONFLICT", () => buildLedgerAdd({ ...input, rocket: after, createdAt: 101 }));
  expectCode("PERMISSION", () => buildLedgerAdd({ ...input, pubkey: OUTSIDER }));
  expectCode("REFUSED", () => buildLedgerAdd({ ...input, votes: [] }));
  const other = { ...target, rocket: `31108:${OWNER}:Other` };
  expectCode("BAD_REQUEST", () => buildLedgerAdd({ ...input, request: other }));
});

Deno.test("ledger: refuses a bloom filter or unreadable entries, even with an override", () => {
  for (const extra of [["bloom", "32", "[1]"], ["merit", "garbage"]]) {
    const rocket = rocketWith([...POWERED, extra]);
    const override = { reason: "Because" };
    expectCode(
      "REFUSED",
      () =>
        buildLedgerAdd({ rocket, request: request(rocket), votes: [], pubkey: ROOT_OWNER, createdAt: 100, override }),
    );
  }
});

Deno.test("merit requests: both problem spellings are read, 1971 is written", () => {
  const input = { rocket: `31108:${OWNER}:R`, problem: { coordinate: problem(OWNER, "2") }, merits: 5, createdAt: 1 };
  const template = buildMeritRequest(input);
  expect(template.tags[0]!.slice(0, 3)).toEqual(["problem", "1971", problem(OWNER, "2")]);
  for (const spelling of ["1971", "31971"]) {
    const tags = template.tags.map((tag) => tag[0] === "problem" ? [tag[0], spelling, ...tag.slice(2)] : tag);
    expect(parseMeritRequest(event(1409, OWNER, 1, tags))!.problem!.coordinate).toBe(problem(OWNER, "2"));
  }
  for (const merits of ["0", "-5", "1.5", "1e9", "99999999999999999999", ""]) {
    const tags = template.tags.map((tag) => tag[0] === "merits" ? ["merits", merits] : tag);
    expect(parseMeritRequest(event(1409, OWNER, 1, tags))).toBeUndefined();
  }
  expectCode("BAD_REQUEST", () => buildMeritRequest({ ...input, merits: 0.5 }));
  expectCode("BAD_REQUEST", () => buildMeritRequest({ ...input, problem: undefined }));
});

Deno.test("commerce: auctions need a Bitcoin block and merits the seller may sell", () => {
  const rocket = rocketWith([lot(ALICE, hex("a"), 0, 5), lot(ALICE, hex("b"), 1, 5), lot(BOB, hex("c"), 0, 5)]);
  const address = "bc1qtf22ukgvyd6l8ne880uzc9pjgmyh2snqvpqajg";
  const input = {
    rocket,
    pubkey: ALICE,
    requestIds: [hex("a")],
    startPrice: 10,
    endPrice: 5,
    address,
    bitcoin: { height: 1, hash: hex("0") },
    createdAt: 1,
  };
  expect(parseAuction(sign(buildAuction(input), ALICE))).toMatchObject({ startPrice: 10, merits: 5, address });
  expectCode("BAD_REQUEST", () => buildAuction({ ...input, bitcoin: undefined as never }));
  expectCode("BAD_REQUEST", () => buildAuction({ ...input, endPrice: 11 }));
  expectCode("BAD_REQUEST", () => buildAuction({ ...input, address: "nope" }));
  expectCode("REFUSED", () => buildAuction({ ...input, requestIds: [hex("b")] }));
  expectCode("PERMISSION", () => buildAuction({ ...input, requestIds: [hex("c")] }));
  expectCode("NOT_FOUND", () => buildAuction({ ...input, requestIds: [hex("d")] }));

  const paid = parsePaymentAddress(sign(buildPaymentAddress(address, rocket.coordinate, 1), ALICE))!;
  expect([paid.address, paid.rocket]).toEqual([address, rocket.coordinate]);
  const product = buildProduct({ name: "[Shirt] SIZE: S", rocket: rocket.coordinate, createdAt: 1 });
  expect(parseProduct(sign(product, ALICE))).toMatchObject({ group: "Shirt", rocket: rocket.coordinate });
});

Deno.test("bitcoin addresses: mainnet ones with a valid checksum, by the BIP-173 and BIP-350 vectors", () => {
  const good = [
    "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4",
    "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
    "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
  ];
  const bad = {
    testnet: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    "testnet base58": "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn",
    "human-readable part": "tc1qw508d6qejxtdg4y5r3zarvary0c5xw7kg3g4ty",
    "v0 checksum": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5",
    "bech32m on v0": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh",
    "bech32 on v1": "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd",
    "bech32 on v16": "BC1S0XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ54WELL",
    "checksum character": "bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4",
    "witness version": "BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R",
    "one byte": "bc1pw5dgrnzv",
    "41 bytes": "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v8n0nx0muaewav253zgeav",
    "v0 length": "BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P",
    "zero padding": "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v07qwwzcrf",
    empty: "bc1gmk9yu",
    "mixed case": "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3T4",
    // Valid by BIP-350, but nobody can lock money to these.
    "v1 with 40 bytes": "bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y",
    "unused v2": "bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs",
    "unused v16": "BC1SW50QGDZ25J",
    "base58 typo": "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb",
    "swapped letters": "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNyL",
    space: " 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
  };
  expect(good.filter((address) => !isBitcoinAddress(address))).toEqual([]);
  expect(Object.entries(bad).filter(([, address]) => isBitcoinAddress(address))).toEqual([]);
  expectCode("BAD_REQUEST", () => buildPaymentAddress(bad["v0 checksum"], undefined, 1));
});

Deno.test("rocket states: never longer than readers accept", () => {
  const near = rocketWith([lot(ALICE, hex("a"), 1, 5), ["proof_full", "x".repeat(MAX_EVENT_LENGTH - 500)]]);
  const request = parseMeritRequest(sign(
    buildMeritRequest({ rocket: near.coordinate, problemText: "Work", merits: 1, createdAt: 1 }),
    BOB,
  ))!;
  const override = { reason: "Because" };
  const input = { rocket: near, request, votes: [], pubkey: near.author, createdAt: near.createdAt + 1, override };
  expect(expectCode("REFUSED", () => buildLedgerAdd(input)).message).toContain("readers accept");
  const links = [{ url: `https://example.com/${"x".repeat(500)}`, label: "x" }];
  expectCode("REFUSED", () => buildRocketEdit(near, near.author, { links }, near.createdAt + 1));
});
