import { expect } from "@std/expect";
import { NostrConnectProvider, PrivateKeySigner } from "applesauce-signers";
import { DEFAULT_RELAYS } from "../../config.ts";
import { type Paths, resolvePaths } from "../../paths.ts";
import type { MethodName, Params, Result } from "../../rpc/methods.ts";
import type { SignerExpectation } from "../../rpc/protocol.ts";
import { RpcClient } from "../../rpc/client.ts";
import { SignerStore } from "../../secrets/store.ts";
import { expectedSigner, generateKey, pubkeyOf } from "../../signer.ts";
import { testKey } from "../../testing/events.ts";
import { TestRelay } from "../../testing/relay.ts";
import { PERMISSIONS } from "../live-signer.ts";
import { runDaemon } from "../main.ts";
import { createPool } from "../pool.ts";
import type { HandlerContext } from "../server.ts";
import { Session } from "../session.ts";

// Closed sockets and their timers outlive a test by a few ms, which Deno's leak checks would report.
const options = { sanitizeOps: false, sanitizeResources: false };

function context(expect?: SignerExpectation) {
  const events: unknown[] = [], notes: string[] = [];
  const ctx: HandlerContext = {
    emit: (data) => events.push(data),
    warn: () => {},
    progress: (note) => notes.push(note),
    signal: new AbortController().signal,
    expect,
  };
  return { ctx, events, notes };
}

/** A temporary home whose sessions never see this process's NOSTROCKET_KEY or the keychain. */
class Home implements AsyncDisposable {
  readonly #sessions: Session[] = [];
  private constructor(readonly paths: Paths) {}

  static async create(): Promise<Home> {
    return new Home(resolvePaths(await Deno.makeTempDir()));
  }

  open(key = "", connectTimeout?: number): Session {
    const session = new Session(this.paths, {
      key,
      connectTimeout,
      signers: new SignerStore(this.paths, undefined, "off"),
    });
    this.#sessions.push(session);
    session.start();
    return session;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const session of this.#sessions) await session.dispose();
    await Deno.remove(this.paths.dataDir, { recursive: true });
  }
}

async function call<M extends MethodName>(
  session: Session,
  method: M,
  params: Params<M>,
  ctx = context().ctx,
): Promise<Result<M>> {
  // deno-lint-ignore no-explicit-any
  return await (session.handlers()[method] as any)(params, ctx);
}

const template = { kind: 1111, content: "hi", created_at: 5, tags: [["t", "x"]] };

/** A remote signer on a test relay. */
async function bunker(
  relay: TestRelay,
  secret: string | undefined,
  user = testKey(),
  onSignEvent?: () => Promise<boolean>,
) {
  const pool = createPool();
  const permissions: string[][] = [];
  const provider = new NostrConnectProvider({
    relays: [relay.url],
    upstream: new PrivateKeySigner(user.secret),
    bunkerSecret: secret,
    pool,
    onConnect: (_client, asked) => {
      permissions.push(asked);
      return true;
    },
    onSignEvent,
  });
  // Without a secret it waits for a nostrconnect:// URI instead of listening for a client.
  if (secret) await provider.start();
  return {
    user,
    provider,
    permissions,
    uri: await provider.getBunkerURI(),
    async [Symbol.asyncDispose]() {
      await provider.stop();
      pool.close();
    },
  };
}

Deno.test("a session without a signer serves reads and reports NO_SIGNER for writes", options, async () => {
  await using home = await Home.create();
  const session = home.open();
  const error = await session.signer(context().ctx).catch((e) => e);
  expect([error.code, typeof error.hint]).toEqual(["NO_SIGNER", "string"]);
  const status = await session.status();
  expect(status.signer).toEqual({ type: "none", state: "none" });
  expect(status.events).toBe(0);
  const event = testKey().sign({ kind: 1 });
  await session.store.add(event);
  expect((await session.store.getEvent(event.id))?.id).toBe(event.id);
  await expect(call(session, "signer.setKey", { key: "bad" })).rejects.toThrow("Not a valid");
  await expect(call(session, "signer.setKey", {})).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(call(session, "config.set", { key: "toString", values: ["x"] })).rejects.toThrow("Unknown config key");
});

Deno.test("set-key stores the signer, signs exactly the template, and survives a restart", options, async () => {
  await using home = await Home.create();
  const session = home.open();
  const key = generateKey();
  const status = await call(session, "signer.setKey", { key });
  expect([status.type, status.state, status.pubkey, status.storage]).toEqual(["key", "ready", pubkeyOf(key), "file"]);
  expect(JSON.stringify(status)).not.toContain(key);
  const signer = await session.signer(context().ctx);
  const event = await signer.sign({ ...template, extra: "dropped" } as typeof template);
  expect([event.pubkey, event.kind, event.content, event.created_at, event.tags]).toEqual(
    [pubkeyOf(key), 1111, "hi", 5, [["t", "x"]]],
  );
  expect((await home.open().signer(context().ctx)).pubkey).toBe(pubkeyOf(key));
});

Deno.test("signer changes refuse to replace a stored identity without force", options, async () => {
  await using home = await Home.create();
  const session = home.open();
  const key = generateKey();
  await call(session, "signer.setKey", { key });
  const refused = { code: "SIGNER_EXISTS" };
  const uri = `bunker://${pubkeyOf(key)}?relay=ws://127.0.0.1:1`;
  await expect(call(session, "signer.setKey", { generate: true })).rejects.toMatchObject(refused);
  await expect(call(session, "signer.connect", { uri })).rejects.toMatchObject(refused);
  await expect(call(session, "signer.nostrconnect", { relays: ["wss://r"] })).rejects.toMatchObject(refused);
  await expect(call(session, "signer.logout", {})).rejects.toMatchObject(refused);
  expect((await call(session, "signer.setKey", { key })).pubkey).toBe(pubkeyOf(key));
  // A signer obtained before a forced replacement must not sign as the old identity.
  const old = await session.signer(context().ctx);
  const next = await call(session, "signer.setKey", { generate: true, force: true });
  expect(next.pubkey).not.toBe(pubkeyOf(key));
  await expect(old.sign(template)).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await call(session, "signer.logout", { force: true })).state).toBe("none");
  // Two first-time set-keys at once: one identity wins, the other is refused.
  const both = await Promise.allSettled([1, 2].map(() => call(session, "signer.setKey", { generate: true })));
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
});

Deno.test("NOSTROCKET_KEY overrides the stored signer and is never written", options, async () => {
  await using home = await Home.create();
  const stored = generateKey(), key = generateKey();
  await call(home.open(), "signer.setKey", { key: stored });
  const before = await Deno.readTextFile(home.paths.signer);
  const session = home.open(key);
  expect((await session.signer(context(expectedSigner(key)).ctx)).pubkey).toBe(pubkeyOf(key));
  expect(session.signerStatus().storage).toBe("env");
  await expect(call(session, "signer.setKey", { generate: true, force: true })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(await Deno.readTextFile(home.paths.signer)).toBe(before);
  const broken = home.open("nsec1nonsense");
  await expect(broken.signer(context({ invalid: true }).ctx)).rejects.toMatchObject({ code: "NO_SIGNER" });
  expect(JSON.stringify(await broken.status())).not.toContain("nonsense");
});

Deno.test(
  "a caller gets CONFLICT when it expects another signer, or did not name the key only the daemon was given",
  options,
  async () => {
    await using home = await Home.create();
    const key = generateKey(), other = generateKey();
    const session = home.open(key);
    const as = (value: string) => session.signer(context(expectedSigner(value)).ctx);
    expect((await as(key)).pubkey).toBe(pubkeyOf(key));
    await expect(as(other)).rejects.toMatchObject({ code: "CONFLICT", data: { daemon: pubkeyOf(key) } });
    // The daemon's own user pubkey as the remote signer is still not proof of whom that bunker signs for.
    await expect(as(`bunker://${pubkeyOf(key)}?relay=wss://r.example`)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(as("typo")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Whoever does not set NOSTROCKET_KEY means the stored signer, not the key this daemon happens to run with.
    for (const expected of [undefined, { stored: true } as const, { nobody: true } as const]) {
      await expect(session.signer(context(expected).ctx)).rejects.toMatchObject({ code: "CONFLICT" });
    }
    await using keyed = await Home.create();
    const stored = keyed.open();
    await call(stored, "signer.setKey", { key: other });
    expect((await stored.signer(context({ stored: true }).ctx)).pubkey).toBe(pubkeyOf(other));
    await expect(stored.signer(context({ nobody: true }).ctx)).rejects.toMatchObject({ code: "CONFLICT" });
    // A malformed expectation is a mismatch, never a pass.
    await expect(session.signer(context({} as SignerExpectation).ctx)).rejects.toMatchObject({ code: "CONFLICT" });
    await using empty = await Home.create();
    const error = await empty.open().signer(context(expectedSigner(key)).ctx).catch((e) => e);
    expect([error.code, error.hint]).toEqual(["NO_SIGNER", expect.stringContaining("daemon restart")]);
  },
);

Deno.test("signer connect: bunker URI, exact permissions, matching credential, offline restart", options, async () => {
  await using relay = TestRelay.start();
  await using home = await Home.create();
  await using remote = await bunker(relay, "hush-secret");
  const session = home.open();
  const status = await call(session, "signer.connect", { uri: remote.uri });
  expect([status.type, status.state, status.pubkey]).toEqual(["bunker", "ready", remote.user.pubkey]);
  expect(JSON.stringify(status)).not.toContain("hush");
  expect(remote.permissions).toEqual([PERMISSIONS]);
  expect(PERMISSIONS).toEqual([
    "get_public_key",
    ...[31971, 1111, 1418, 1419, 5, 31108, 1409, 1410, 1412, 1413, 1908].map((kind) => `sign_event:${kind}`),
  ]);
  const signer = await session.signer(context(expectedSigner(remote.uri)).ctx);
  expect((await signer.sign(template)).pubkey).toBe(remote.user.pubkey);
  await expect(session.signer(context(expectedSigner(`${remote.uri}x`)).ctx)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  // The identity is known again after a restart without the remote answering, and signing resumes when it is back.
  await relay.goOffline();
  const restarted = home.open();
  const again = await restarted.signer(context(expectedSigner(remote.uri)).ctx);
  expect(again.pubkey).toBe(remote.user.pubkey);
  const before = relay.requests.length;
  relay.goOnline();
  // NIP-46 requests are ephemeral, so both ends must be subscribed again first.
  const deadline = Date.now() + 15_000;
  while (relay.requests.length < before + 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect((await again.sign(template)).pubkey).toBe(remote.user.pubkey);
});

Deno.test("signer connect: a refusing bunker fails without repeating the secret", options, async () => {
  await using relay = TestRelay.start();
  await using home = await Home.create();
  await using remote = await bunker(relay, "right-secret");
  const session = home.open();
  const uri = remote.uri.replace("right-secret", "wrong-secret");
  const error = await call(session, "signer.connect", { uri }).catch((e) => e);
  expect(error.code).toBe("REFUSED");
  expect(JSON.stringify([error.message, error.hint, error.data])).not.toContain("wrong-secret");
  expect(session.signerStatus()).toEqual({ type: "none", state: "none" });
  for (const bad of ["bunker://nothex?relay=wss://r&secret=oops", "nbunksec1oops", "https://x"]) {
    const invalid = await call(session, "signer.connect", { uri: bad }).catch((e) => e);
    expect([invalid.code, invalid.message.includes("oops")]).toEqual(["BAD_REQUEST", false]);
  }
});

Deno.test(
  "signer login: the app answers the nostrconnect URI, which asks for the same permissions",
  options,
  async () => {
    await using relay = TestRelay.start();
    await using home = await Home.create();
    await using remote = await bunker(relay, undefined);
    const session = home.open();
    const { ctx, events } = context();
    const done = call(session, "signer.nostrconnect", { relays: [relay.url], timeout: 10_000 }, ctx);
    while (!events.length) await new Promise((resolve) => setTimeout(resolve, 5));
    const { uri } = events[0] as { uri: string };
    expect(new URL(uri).searchParams.get("perms")).toBe(PERMISSIONS.join(","));
    await remote.provider.start(uri);
    expect((await done).pubkey).toBe(remote.user.pubkey);
    expect((await (await session.signer(context().ctx)).sign(template)).pubkey).toBe(remote.user.pubkey);
  },
);

Deno.test(
  "NOSTROCKET_KEY may be a bunker URI; one that was offline is retried by the next write",
  options,
  async () => {
    await using relay = TestRelay.start();
    await using home = await Home.create();
    await using remote = await bunker(relay, "hush-secret");
    await relay.goOffline();
    const session = home.open(remote.uri, 3_000);
    const { ctx, notes } = context(expectedSigner(remote.uri));
    await expect(session.signer(ctx)).rejects.toMatchObject({ code: "NO_SIGNER" });
    // It shared the attempt that was under way.
    expect(notes).toEqual(["waiting for the signer to connect"]);
    expect(session.signerStatus()).toMatchObject({ type: "bunker", state: "error", storage: "env" });
    const before = relay.requests.length;
    relay.goOnline();
    while (relay.requests.length === before) await new Promise((resolve) => setTimeout(resolve, 20));
    const signer = await session.signer(context(expectedSigner(remote.uri)).ctx);
    expect(signer.pubkey).toBe(remote.user.pubkey);
    await expect(Deno.stat(home.paths.signer)).rejects.toBeInstanceOf(Deno.errors.NotFound);
  },
);

Deno.test("publish reports relays, refuses local hints and stores the event", options, async () => {
  await using relay = TestRelay.start();
  await using hinted = TestRelay.start();
  await using home = await Home.create();
  const key = generateKey();
  const session = home.open(key);
  await call(session, "config.set", { key: "relays", values: [relay.url] });
  const event = await (await session.signer(context(expectedSigner(key)).ctx)).sign(template);
  const result = await session.publish(event, { hints: [hinted.url, "nonsense"] });
  expect(result.relays.map((r) => [r.relay.replace(/\/$/, ""), r.ok])).toEqual([[relay.url, true]]);
  expect(result.refused).toEqual([hinted.url, "nonsense"]);
  expect(hinted.published).toEqual([]);
  expect(await session.store.hasEvent(event.id)).toBe(true);
  await call(session, "config.set", { key: "allow-hosts", values: ["127.0.0.1"] });
  expect((await session.publish(event, { hints: [hinted.url] })).relays.length).toBe(2);
  expect((await session.status()).relays).toContainEqual({ url: relay.url, connected: true });
  relay.reject = "blocked: no";
  const unsent = await (await session.signer(context(expectedSigner(key)).ctx)).sign({
    ...template,
    content: "unsent",
  });
  await expect(session.publish(unsent)).rejects.toMatchObject({ code: "REFUSED" });
  expect(await session.store.hasEvent(unsent.id)).toBe(false);
});

Deno.test("config and signer changes are announced, and config edits are not lost to each other", options, async () => {
  await using home = await Home.create();
  const session = home.open();
  await session.signer(context().ctx).catch(() => {});
  const configs: number[] = [], keys: (string | undefined)[] = [];
  session.config$.subscribe((config) => configs.push(Object.keys(config).length));
  session.pubkey$.subscribe((pubkey) => keys.push(pubkey));
  await Promise.all([
    call(session, "config.set", { key: "relays", values: ["wss://a.example"] }),
    call(session, "config.set", { key: "allow-hosts", values: ["localhost"] }),
    call(session, "config.set", { key: "extra-relays", values: ["wss://b.example"] }),
  ]);
  expect((await call(session, "config.get", {})).configured.length).toBe(3);
  expect(await session.relays()).toEqual(["wss://a.example", "wss://b.example"]);
  expect((await call(session, "config.unset", { key: "relays" })).relays.length).toBe(DEFAULT_RELAYS.length);
  const { pubkey } = await call(session, "signer.setKey", { generate: true });
  expect(keys).toEqual([undefined, pubkey]);
  // The first change may come before the file was first read, which is then not needed.
  expect(configs.slice(-4)).toEqual([1, 2, 3, 2]);
});

Deno.test("writes that meet an offline bunker together share one new attempt", options, async () => {
  await using relay = TestRelay.start();
  await using home = await Home.create();
  await using remote = await bunker(relay, "hush-secret");
  await relay.goOffline();
  const session = home.open(remote.uri, 600);
  await session.signer(context(expectedSigner(remote.uri)).ctx).catch(() => {});
  const began = Date.now();
  const writers = Array.from({ length: 5 }, () => context(expectedSigner(remote.uri)));
  const outcomes = await Promise.allSettled(writers.map(({ ctx }) => session.signer(ctx)));
  expect(outcomes.map(({ status }) => status)).toEqual(Array(5).fill("rejected"));
  expect(Date.now() - began).toBeLessThan(1_100);
  expect(writers.flatMap(({ notes }) => notes).filter((note) => note.startsWith("trying")).length).toBe(1);
});

Deno.test("the daemon stops at once while a remote signature is pending", options, async () => {
  await using relay = TestRelay.start();
  await using home = await Home.create();
  await using remote = await bunker(relay, "hush-secret", testKey(), () => new Promise(() => {}));
  const stop = new AbortController(), listening = Promise.withResolvers<void>();
  const signing = Promise.withResolvers<void>();
  const done = runDaemon(home.paths, {
    signal: stop.signal,
    onListening: listening.resolve,
    session: (paths) => {
      const session = new Session(paths, { key: remote.uri, signers: new SignerStore(paths, undefined, "off") });
      const handlers = session.handlers();
      session.handlers = () => ({
        ...handlers,
        "signer.logout": async (_params, ctx) => {
          const signer = await session.signer(ctx);
          setTimeout(signing.resolve, 100);
          await signer.sign(template);
          return session.signerStatus();
        },
      });
      return session;
    },
  });
  await listening.promise;
  const rpc = await RpcClient.connect(home.paths.socket, expectedSigner(remote.uri));
  const write = rpc.call("signer.logout", {}).catch((error) => error);
  await signing.promise;
  const began = Date.now();
  stop.abort();
  expect(await done).toBe("stopped");
  expect(Date.now() - began).toBeLessThan(2_000);
  expect((await write).code).toBe("DAEMON_UNAVAILABLE");
});

Deno.test("a config file that cannot be read does not end the status stream", options, async () => {
  await using home = await Home.create();
  await Deno.writeTextFile(home.paths.config, "{broken");
  const session = home.open();
  const keys: (string | undefined)[] = [];
  let failure: unknown;
  session.status$.subscribe({ next: ({ signer }) => keys.push(signer.pubkey), error: (error) => failure = error });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const { pubkey } = await call(session, "signer.setKey", { generate: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(failure).toBeUndefined();
  expect(keys.at(-1)).toBe(pubkey);
});

Deno.test("session disposal releases relay setup and queued writes", options, async () => {
  await using home = await Home.create();
  const session = new Session(home.paths, { key: "" });
  session.start();
  expect(session.pool.add$.observed).toBe(true);
  const blocked = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const first = session.queueWrite("same", async () => {
    started.resolve();
    await blocked.promise;
  });
  await started.promise;
  const next = session.queueWrite("same", async () => "ran");
  const results = Promise.allSettled([first, next]);
  await session.dispose();
  blocked.resolve();
  expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(session.pool.add$.observed).toBe(false);
});
