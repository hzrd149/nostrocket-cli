import { expect } from "@std/expect";
import { resolvePaths } from "../../paths.ts";
import { RpcServer } from "../../daemon/server.ts";
import { Session } from "../../daemon/session.ts";
import { SignerStore } from "../../secrets/store.ts";
import { generateKey, pubkeyOf } from "../../signer.ts";
import { connectDaemon } from "../connect.ts";

async function withKey<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const before = Deno.env.get("NOSTROCKET_KEY");
  if (value === undefined) Deno.env.delete("NOSTROCKET_KEY");
  else Deno.env.set("NOSTROCKET_KEY", value);
  try {
    return await fn();
  } finally {
    if (before === undefined) Deno.env.delete("NOSTROCKET_KEY");
    else Deno.env.set("NOSTROCKET_KEY", before);
  }
}

Deno.test("any method that signs fails CONFLICT for a client whose NOSTROCKET_KEY is someone else", async () => {
  const paths = resolvePaths(await Deno.makeTempDir());
  const key = generateKey(), other = generateKey();
  const session = new Session(paths, { key, signers: new SignerStore(paths, undefined, "off") });
  session.start();
  // Stands in for a write command: it says nothing about identity, and gets the check through `signer(ctx)`.
  const server = new RpcServer({
    "signer.status": () => session.signerStatus(),
    "signer.logout": async (_params, ctx) => ({ pubkey: (await session.signer(ctx)).pubkey }),
  });
  const serving = server.serve(Deno.listen({ transport: "unix", path: paths.socket }));
  const write = (value: string | undefined) =>
    withKey(value, async () => {
      const rpc = await connectDaemon(paths, { autostart: false });
      try {
        expect((await rpc.call("signer.status", {})).pubkey).toBe(pubkeyOf(key));
        return await rpc.call("signer.logout", {}).catch((e) => e);
      } finally {
        await rpc.close();
      }
    });
  // A key that only the daemon was given is not for everybody who finds the daemon running.
  const unnamed = await write(undefined);
  expect([unnamed.code, unnamed.message]).toEqual(["CONFLICT", expect.stringContaining("NOSTROCKET_KEY")]);
  expect(unnamed.hint).toContain("daemon restart");
  expect(session.signerStatus().storage).toBe("env");
  expect((await write(key)).pubkey).toBe(pubkeyOf(key));
  expect((await write(other)).code).toBe("CONFLICT");
  server.close();
  await serving;
  await session.dispose();
  await Deno.remove(paths.dataDir, { recursive: true });
});

Deno.test("NOSTROCKET_KEY never crosses the socket", async () => {
  const paths = resolvePaths(await Deno.makeTempDir());
  for (const value of [generateKey(), `bunker://${"a".repeat(64)}?relay=wss://r.example&secret=hush-secret`]) {
    const listener = Deno.listen({ transport: "unix", path: paths.socket });
    const sent = (async () => {
      const conn = await listener.accept();
      return await new Response(conn.readable).text();
    })();
    await withKey(value, async () => {
      const rpc = await connectDaemon(paths, { autostart: false });
      void rpc.call("signer.status", {}).catch(() => {});
      // The peer never answers, so close once the request has been written.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await Promise.race([rpc.close(), new Promise((resolve) => setTimeout(resolve, 500))]);
    });
    const text = await sent;
    expect(text).toContain('"signer":{');
    expect(text).not.toContain(value);
    expect(text).not.toContain("hush");
    listener.close();
  }
  await Deno.remove(paths.dataDir, { recursive: true });
});
