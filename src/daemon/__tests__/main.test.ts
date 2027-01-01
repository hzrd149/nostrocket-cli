import { expect } from "@std/expect";
import { resolvePaths } from "../../paths.ts";
import { RpcClient } from "../../rpc/client.ts";
import { connectDaemon } from "../../rpc/connect.ts";
import { runDaemon } from "../main.ts";

Deno.test("one daemon per data directory: the second loses the lock and a stale socket is replaced", async () => {
  const dir = await Deno.makeTempDir();
  const paths = resolvePaths(`${dir}/id`);
  await Deno.mkdir(paths.dataDir, { recursive: true });
  await Deno.writeTextFile(paths.socket, "stale");

  const stop = new AbortController();
  const listening = Promise.withResolvers<void>();
  const first = runDaemon(paths, { signal: stop.signal, onListening: listening.resolve });
  await listening.promise;
  expect(await runDaemon(paths)).toBe("already-running");

  const rpc = await RpcClient.connect(paths.socket);
  const status = await rpc.call("daemon.status", {});
  expect(status.pid).toBe(Deno.pid);
  expect(status.signer.type).toBe("none");
  // The daemon reports the code it runs; from this checkout the commit is known.
  const source = await rpc.call("daemon.source", {});
  expect(source.workflowKinds).toBe(true);
  expect(source.commit).toBe(status.source?.commit);
  expect(["current", "stale", "unknown"]).toContain(source.state);
  expect(await rpc.call("daemon.stop", {})).toEqual({ stopping: true });
  await rpc.close();

  expect(await first).toBe("stopped");
  await expect(Deno.stat(paths.socket)).rejects.toThrow();
  stop.abort();
  await Deno.remove(dir, { recursive: true });
});

Deno.test("a daemon that says nothing at all is given up on, a slow one is not", async () => {
  const dir = await Deno.makeTempDir();
  const serve = (name: string, answer?: (id: number, method: string) => unknown) => {
    const listener = Deno.listen({ transport: "unix", path: `${dir}/${name}` });
    (async () => {
      for await (const conn of listener) {
        const bytes = new Uint8Array(4096);
        for (let n; (n = await conn.read(bytes).catch(() => null)) !== null;) {
          const { id, method } = JSON.parse(new TextDecoder().decode(bytes.subarray(0, n)));
          const text = answer?.(id, method);
          if (text) await conn.write(new TextEncoder().encode(`${JSON.stringify(text)}\n`));
        }
        conn.close();
      }
    })().catch(() => {});
    return listener;
  };
  using _frozen = serve("frozen");
  using _slow = serve("slow", (id, method) => method === "daemon.source" && { jsonrpc: "2.0", id, result: null });
  const frozen = await RpcClient.connect(`${dir}/frozen`, undefined, undefined, 50);
  const write = await RpcClient.connect(`${dir}/frozen`, undefined, undefined, 50);
  const slow = await RpcClient.connect(`${dir}/slow`, undefined, undefined, 50);
  let ended = false;
  const signing = slow.call("problem.next", {}).catch(() => ended = true);
  await expect(frozen.call("problem.next", {})).rejects.toMatchObject({
    code: "DAEMON_UNAVAILABLE",
    message: expect.stringContaining("has not answered"),
  });
  // Also for whatever is asked next, as when the first question was only a check.
  await expect(frozen.call("problem.next", {})).rejects.toMatchObject({
    message: expect.stringContaining("has not answered"),
  });
  await expect(write.call("problem.edit", { ref: "x", title: "y" })).rejects.toMatchObject({ code: "UNCERTAIN" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(ended).toBe(false);
  await slow.close();
  await signing;
  await Deno.remove(dir, { recursive: true });
});

Deno.test("a data directory that cannot be written is named", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.chmod(dir, 0o500);
  await expect(connectDaemon(resolvePaths(dir))).rejects.toMatchObject({
    code: "PERMISSION",
    message: expect.stringContaining(dir),
  });
  await Deno.chmod(dir, 0o700);
  await Deno.remove(dir);
});
