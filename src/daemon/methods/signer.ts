import { NostrConnectSigner, PrivateKeySigner } from "applesauce-signers";
import { CliError } from "../../rpc/errors.ts";
import { fingerprint, generateKey, parseCredential, parseSecretKey, pubkeyOf } from "../../signer.ts";
import { connectRemote, PERMISSIONS, remoteError, remoteOptions, withSignal } from "../live-signer.ts";
import type { Handlers } from "../main.ts";
import type { SessionControl } from "../session.ts";

/** How long `signer connect` waits: the user may have to approve the request in their signer app. */
const APPROVAL_TIMEOUT = 120_000;

export function signerHandlers(session: SessionControl): Handlers {
  return {
    "signer.status": () => session.signerStatus(),
    "signer.setKey": async ({ key, generate, force }) => {
      if (!key === !generate) throw new CliError("BAD_REQUEST", "Pass a key or ask to generate one");
      const hex = key ? parseSecretKey(key) : generateKey();
      await session.guardSigner(force, pubkeyOf(hex));
      return session.replaceSigner({ type: "key", key: hex }, force);
    },
    "signer.connect": async ({ uri, force }, ctx) => {
      const credential = /^(bunker:\/\/|nbunksec1)/.test(uri.trim()) ? parseCredential(uri) : undefined;
      if (!credential || credential.type === "key") {
        throw new CliError("BAD_REQUEST", "Expected a bunker:// URI or an nbunksec1… session");
      }
      // Before the handshake, so nobody approves a connection that is then refused.
      await session.guardSigner(force);
      const { signer, pubkey } = await connectRemote(
        credential,
        session.pool,
        (auth) => ctx.emit({ auth }),
        AbortSignal.any([ctx.signal, AbortSignal.timeout(APPROVAL_TIMEOUT)]),
      );
      const credentials = [fingerprint(credential.value)];
      return session.replaceSigner(
        { type: "bunker", nbunksec: signer.getNbunksec(), pubkey, credentials },
        force,
        signer,
      );
    },
    "signer.nostrconnect": async ({ relays, name, timeout, force }, ctx) => {
      if (!relays.length) throw new CliError("BAD_REQUEST", "Pass at least one relay for the remote signer");
      await session.guardSigner(force);
      const signer = new NostrConnectSigner({
        ...remoteOptions(session.pool, (auth) => ctx.emit({ auth })),
        relays,
        signer: new PrivateKeySigner(),
      });
      const abort = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeout ?? 300_000)]);
      let pubkey: string;
      try {
        // Listen before handing out the URI: the signer's reply is ephemeral, so a fast scan would otherwise be lost.
        await signer.open();
        ctx.emit({ uri: signer.getNostrConnectURI({ name: name ?? "nostrocket", permissions: PERMISSIONS }) });
        await signer.waitForSigner(abort);
        pubkey = await withSignal(signer.getPublicKey(), abort);
      } catch (error) {
        await signer.close().catch(() => {});
        if (abort.aborted) throw new CliError("TIMEOUT", "No remote signer connected in time");
        throw error instanceof CliError ? error : remoteError(error);
      }
      return session.replaceSigner({ type: "bunker", nbunksec: signer.getNbunksec(), pubkey }, force, signer);
    },
    "signer.logout": async ({ force }) => {
      // A remote signer keeps its key, so only forgetting a local one is worth a second thought.
      if (session.signerStatus().type !== "bunker") await session.guardSigner(force);
      else await session.guardSigner(true);
      return session.replaceSigner(undefined);
    },
  };
}
