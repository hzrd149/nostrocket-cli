/** What a client refuses to do, whichever command or tool asks: act for a project file, or talk to a stranger's socket. */
import { expect } from "@std/expect";
import { VERSION } from "../../version.ts";
import { type Paths, resolvePaths } from "../../paths.ts";
import { connectDaemon, MAX_LOG, spawnDaemon, tryConnect } from "../connect.ts";
import { EFFECTS } from "../effects.ts";
import { encodeLine, readLines } from "../framing.ts";
import type { MethodName } from "../methods.ts";
import type { RpcRequest } from "../protocol.ts";

/** A stand-in for the daemon that keeps what it is sent; it hangs up when `answer` returns undefined. */
async function withPeer(
  answer: (request: RpcRequest) => unknown,
  run: (paths: Paths, requests: RpcRequest[]) => Promise<void>,
): Promise<void> {
  const paths = resolvePaths(await Deno.makeTempDir());
  const requests: RpcRequest[] = [];
  const listener = Deno.listen({ transport: "unix", path: paths.socket });
  const serving = (async () => {
    for await (const conn of listener) {
      for await (const message of readLines(conn.readable)) {
        const request = message as RpcRequest;
        requests.push(request);
        const result = answer(request);
        if (result === undefined) break;
        await conn.write(encodeLine({ jsonrpc: "2.0", id: request.id, result }));
      }
      try {
        conn.close();
      } catch {
        // the client was first
      }
    }
  })();
  try {
    await run(paths, requests);
  } finally {
    listener.close();
    await serving.catch(() => {});
    await Deno.remove(paths.dataDir, { recursive: true });
  }
}

const METHODS = Object.keys(EFFECTS) as MethodName[];

Deno.test("a profile that only a project file selects may read, but neither sign nor change settings", async () => {
  await withPeer(() => ({}), async (paths, requests) => {
    const choice = { profile: "work", file: "/repo/.nostrocket.local.json" };
    const project = { profile: { value: choice.profile, file: choice.file } };
    const rpc = await connectDaemon({ ...paths, project }, { autostart: false });
    for (const method of METHODS) {
      const error = await rpc.call(method, { ref: "x" } as never).then(() => undefined, (error) => error);
      if (EFFECTS[method] === "none") expect([method, error]).toEqual([method, undefined]);
      else {
        expect([method, error?.code, error?.data]).toEqual([method, "CONFLICT", choice]);
        expect(error.hint).toContain("--profile work");
      }
    }
    // A method this client does not know could sign.
    await expect(rpc.call("problem.burn" as MethodName, {})).rejects.toMatchObject({ code: "CONFLICT" });
    expect(requests.map(({ method }) => method)).toEqual(METHODS.filter((method) => EFFECTS[method] === "none"));
    // For daemons to refuse on their own.
    for (const { signer } of requests) expect(signer).toEqual({ nobody: true });
    await rpc.close();
  });
});

Deno.test("a rocket from the project file is announced in full, and sent in full, before a write", async () => {
  const coordinate = `31108:${"e".repeat(64)}:Routstr`;
  const reply = ({ method }: RpcRequest) => method === "rocket.show" ? { coordinate } : {};
  await withPeer(reply, async (paths, requests) => {
    const project = { rocket: { value: "Routstr", file: "/repo/.nostrocket.json" } };
    const rpc = await connectDaemon({ ...paths, project }, { autostart: false });
    const notes: string[] = [];
    rpc.onWarning = (message) => notes.push(message);
    await rpc.call("merit.list", { rocket: "Routstr" });
    expect(notes).toEqual([]);
    await rpc.call("merit.request", { rocket: "Routstr", merits: 5 });
    expect(notes).toEqual([`/repo/.nostrocket.json chose the rocket: ${coordinate}`]);
    expect(requests.at(-1)).toMatchObject({ method: "merit.request", params: { rocket: coordinate, merits: 5 } });
    await rpc.call("merit.request", { rocket: "Other", merits: 5 });
    expect(notes.length).toBe(1);
    await rpc.close();
  });
});

Deno.test("a daemon with the same version but legacy event kinds can read, never send a workflow event", async () => {
  await withPeer(() => ({ version: VERSION, state: "current" }), async (paths, requests) => {
    const rpc = await connectDaemon(paths, { autostart: false });
    try {
      const refused = {
        code: "NOT_READY",
        hint: expect.stringContaining("nostrocket daemon restart"),
        data: { outcome: "not-published", retry: "safe" },
      };
      await expect(rpc.call("problem.claim", { ref: "a" })).rejects.toMatchObject(refused);
      await expect(rpc.call("problem.solve", { ref: "a", proof: "https://example.org" })).rejects.toMatchObject(
        refused,
      );
      await expect(rpc.call("problem.comment", { ref: "a", text: "hi", dryRun: true })).rejects.toMatchObject(refused);
      await rpc.call("problem.list", {});
      expect(requests.map(({ method }) => method)).toEqual(["daemon.source", "problem.list"]);
    } finally {
      await rpc.close();
    }
  });
});

Deno.test("a daemon that dies during a write leaves its outcome uncertain, and that of a read not", async () => {
  await withPeer(({ method }) => method === "daemon.source" ? { workflowKinds: true } : undefined, async (paths) => {
    const ask = async (method: MethodName, params: unknown) => {
      const rpc = await connectDaemon(paths, { autostart: false });
      const error = await rpc.call(method, params as never).catch((error) => error);
      // Nothing is sent on a closed connection.
      const later = await rpc.call(method, params as never).catch((error) => error);
      await rpc.close();
      expect(later.code).toBe("DAEMON_UNAVAILABLE");
      return error;
    };
    const comment = await ask("problem.comment", { ref: "it's here", text: "x" });
    expect([comment.code, comment.data]).toEqual(["UNCERTAIN", {
      outcome: "uncertain",
      retry: "check-first",
      check: "nostrocket problem comments 'it'\\''s here' --refresh",
    }]);
    const edit = await ask("problem.edit", { ref: "abcd", title: "x" });
    expect([edit.code, edit.data.retry]).toEqual(["UNCERTAIN", "safe"]);
    expect((await ask("problem.edit", { ref: "abcd", dryRun: true })).code).toBe("DAEMON_UNAVAILABLE");
    expect((await ask("problem.list", {})).code).toBe("DAEMON_UNAVAILABLE");
  });
});

Deno.test("nothing connects through a socket directory that others can write to or made", async () => {
  const base = await Deno.makeTempDir();
  const before = Deno.env.get("XDG_RUNTIME_DIR");
  Deno.env.set("XDG_RUNTIME_DIR", base);
  try {
    // Too long for a socket path, so the socket goes elsewhere.
    const paths = resolvePaths(`${base}/${"d".repeat(100)}`);
    const directory = paths.socket.replace(/\/[^/]*$/, "");
    expect(directory.startsWith(`${base}/nostrocket-`)).toBe(true);
    const refused = async (planted = false) => {
      // Without a socket there is nothing to connect to, but nothing is started there either.
      if (planted) await expect(tryConnect(paths)).rejects.toMatchObject({ code: "PERMISSION" });
      await expect(spawnDaemon(paths)).rejects.toMatchObject({ code: "PERMISSION" });
    };
    expect(await tryConnect(paths)).toBeUndefined();
    await Deno.mkdir(directory);
    await Deno.chmod(directory, 0o777);
    const listener = Deno.listen({ transport: "unix", path: paths.socket });
    await refused(true);
    listener.close();
    await Deno.remove(directory, { recursive: true });
    // A link to a directory that is fine by itself.
    await Deno.mkdir(`${base}/mine`, { mode: 0o700 });
    await Deno.symlink(`${base}/mine`, directory);
    await refused();
    await Deno.remove(directory);
    // Somebody else's directory or socket, told by its owner.
    await Deno.mkdir(directory, { mode: 0o700 });
    const own = Deno.listen({ transport: "unix", path: paths.socket });
    const uid = Deno.uid;
    Deno.uid = () => uid()! + 1;
    try {
      await refused(true);
    } finally {
      own.close();
      Deno.uid = uid;
    }
  } finally {
    if (before === undefined) Deno.env.delete("XDG_RUNTIME_DIR");
    else Deno.env.set("XDG_RUNTIME_DIR", before);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("starting a daemon closes its directory to others, and a log that grew large is put aside", async () => {
  const paths = resolvePaths(`${await Deno.makeTempDir()}/home`);
  await Deno.mkdir(paths.dataDir);
  await Deno.chmod(paths.dataDir, 0o777);
  await Deno.writeTextFile(paths.log, "x".repeat(MAX_LOG + 1));
  await Deno.chmod(paths.log, 0o644);
  // An entry that ends at once: only the preparation matters.
  const child = await spawnDaemon(paths, { entry: new URL("data:text/javascript,") });
  child.ref();
  await child.status;
  expect((await Deno.stat(paths.dataDir)).mode! & 0o777).toBe(0o700);
  const [log, old] = await Promise.all([Deno.stat(paths.log), Deno.stat(`${paths.log}.1`)]);
  expect([log.size < 100_000, log.mode! & 0o777, old.size]).toEqual([true, 0o600, MAX_LOG + 1]);
  await Deno.remove(paths.dataDir.replace(/\/home$/, ""), { recursive: true });
});

Deno.test("a folder of something else is neither changed by looking for a daemon nor taken by starting one", async () => {
  const paths = resolvePaths(await Deno.makeTempDir());
  const mode = async () => (await Deno.stat(paths.dataDir)).mode! & 0o777;
  await Deno.chmod(paths.dataDir, 0o775);
  await Deno.writeTextFile(`${paths.dataDir}/notes.txt`, "shared");
  // A name other programs use too.
  await Deno.writeTextFile(paths.config, "{}");
  await expect(connectDaemon(paths, { autostart: false })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
  await expect(connectDaemon(paths)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect([await mode(), [...Deno.readDirSync(paths.dataDir)].length]).toEqual([0o775, 2]);
  // Others could replace a socket here at any moment.
  const listener = Deno.listen({ transport: "unix", path: paths.socket });
  await expect(tryConnect(paths)).rejects.toMatchObject({ code: "PERMISSION" });
  await Deno.chmod(paths.dataDir, 0o755);
  const rpc = await tryConnect(paths);
  expect([rpc !== undefined, await mode()]).toEqual([true, 0o755]);
  await rpc?.close();
  listener.close();
  await Deno.remove(paths.dataDir, { recursive: true });
});
