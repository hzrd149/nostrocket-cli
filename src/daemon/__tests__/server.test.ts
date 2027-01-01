import { expect } from "@std/expect";
import { RpcClient } from "../../rpc/client.ts";
import { CliError } from "../../rpc/errors.ts";
import { RpcServer } from "../server.ts";

async function withServer(
  handlers: ConstructorParameters<typeof RpcServer>[0],
  fn: (socket: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const socket = `${dir}/s.sock`;
  const server = new RpcServer(handlers);
  const serving = server.serve(Deno.listen({ transport: "unix", path: socket }));
  try {
    await fn(socket);
  } finally {
    server.close();
    await serving;
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("calls round-trip results and typed errors", async () => {
  await withServer({
    "daemon.status": () => ({ ok: true }),
    "daemon.stop": () => {
      throw new CliError("NOT_FOUND", "missing", "try again");
    },
  }, async (socket) => {
    const rpc = await RpcClient.connect(socket);
    expect(await rpc.call("daemon.status", {})).toEqual({ ok: true });
    const error = await rpc.call("daemon.stop", {}).catch((e) => e);
    expect(error).toBeInstanceOf(CliError);
    expect([error.code, error.message, error.hint]).toEqual(["NOT_FOUND", "missing", "try again"]);
    const unknown = await rpc.call("signer.status", {}).catch((e) => e);
    expect(unknown.code).toBe("UNKNOWN_METHOD");
    await rpc.close();
  });
});

Deno.test("a daemon predating daemon.source never receives a claim", async () => {
  let calls = 0;
  await withServer({ "problem.claim": () => ++calls }, async (socket) => {
    const rpc = await RpcClient.connect(socket);
    try {
      await expect(rpc.call("problem.claim", { ref: "a" })).rejects.toMatchObject({
        code: "NOT_READY",
        hint: expect.stringContaining("nostrocket daemon restart"),
      });
      expect(calls).toBe(0);
    } finally {
      await rpc.close();
    }
  });
});

Deno.test("streams events before the result and aborts the handler when the caller disconnects", async () => {
  const aborted = Promise.withResolvers<void>();
  await withServer({
    "signer.nostrconnect": async (_params, ctx) => {
      ctx.emit(1);
      ctx.emit(2);
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
      aborted.resolve();
      return null;
    },
  }, async (socket) => {
    const rpc = await RpcClient.connect(socket);
    const events: unknown[] = [];
    const twoEvents = Promise.withResolvers<void>();
    const done = rpc.stream("signer.nostrconnect", { relays: [] }, (data) => {
      events.push(data);
      if (events.length === 2) twoEvents.resolve();
    }).catch((e) => e);
    await twoEvents.promise;
    expect(events).toEqual([1, 2]);
    await rpc.close();
    await aborted.promise;
    expect((await done).code).toBe("DAEMON_UNAVAILABLE");
  });
});

Deno.test("delivers a handler's warnings once each, before resolving its result", async () => {
  await withServer({
    "daemon.status": (_params, ctx) => {
      ctx.warn("still loading");
      ctx.warn("still loading");
      return { ok: true };
    },
    "daemon.stop": () => ({ stopping: true }),
  }, async (socket) => {
    const rpc = await RpcClient.connect(socket);
    const warnings: string[] = [];
    rpc.onWarning = (message) => warnings.push(message);
    expect(await rpc.call("daemon.status", {})).toEqual({ ok: true });
    expect(warnings).toEqual(["still loading"]);
    await rpc.call("daemon.stop", {});
    expect(warnings).toEqual(["still loading"]);
    await rpc.close();
  });
});

Deno.test("delivers progress notes while a request is still running", async () => {
  const gate = Promise.withResolvers<void>();
  await withServer({
    "daemon.status": async (_params, ctx) => {
      ctx.progress("waiting on authority");
      await gate.promise;
      return { ok: true };
    },
  }, async (socket) => {
    const rpc = await RpcClient.connect(socket);
    const noted = Promise.withResolvers<string>();
    rpc.onProgress = (message) => noted.resolve(message);
    const result = rpc.call("daemon.status", {});
    expect(await noted.promise).toBe("waiting on authority");
    gate.resolve();
    expect(await result).toEqual({ ok: true });
    await rpc.close();
  });
});

Deno.test("a client that asks but never reads is dropped instead of filling the memory", async () => {
  const aborted = Promise.withResolvers<void>();
  await withServer({
    "watch": async (_params, ctx) => {
      ctx.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      const chunk = "x".repeat(1024 * 1024);
      for (let sent = 0; sent < 64 && !ctx.signal.aborted; sent++) {
        ctx.emit(chunk);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!ctx.signal.aborted) aborted.reject(new Error("everything was queued"));
      return null;
    },
    "daemon.status": () => "y".repeat(20 * 1024 * 1024),
  }, async (socket) => {
    const conn = await Deno.connect({ transport: "unix", path: socket });
    await conn.write(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"watch","params":{}}\n'));
    await aborted.promise;
    conn.close();
    // One answer may be larger than what is allowed to pile up.
    const rpc = await RpcClient.connect(socket);
    expect(String(await rpc.call("daemon.status", {})).length).toBe(20 * 1024 * 1024);
    await rpc.close();
  });
});

Deno.test("a server that stops lets running requests answer, and says so to those it cut short", async () => {
  const dir = await Deno.makeTempDir();
  const started = Promise.withResolvers<void>();
  const server = new RpcServer({
    "daemon.status": async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return "published";
    },
    "daemon.source": async (_params, ctx) => {
      started.resolve();
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
      throw new CliError("TIMEOUT", "The caller went away", undefined, { outcome: "not-published" });
    },
  });
  const serving = server.serve(Deno.listen({ transport: "unix", path: `${dir}/s.sock` }));
  const rpc = await RpcClient.connect(`${dir}/s.sock`);
  const [publishing, waiting] = [rpc.call("daemon.status", {}), rpc.call("daemon.source", {}).catch((error) => error)];
  await started.promise;
  server.close();
  expect(await publishing).toBe("published");
  expect(await waiting).toMatchObject({ code: "DAEMON_UNAVAILABLE", data: { outcome: "not-published" } });
  await serving;
  await rpc.close();
  await Deno.remove(dir, { recursive: true });
});
