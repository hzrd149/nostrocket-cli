import { expect } from "@std/expect";
import { resolvePaths } from "../../paths.ts";
import { Session } from "../../daemon/session.ts";
import type { MethodName } from "../methods.ts";

// The type checker keeps this list complete and correct; the test proves the daemon serves all of it.
const METHODS: { [M in MethodName]: "core" | "session" } = {
  "cache.status": "session",
  "cache.refresh": "session",
  "cache.backup": "session",
  "cache.checkpoint": "session",
  "daemon.status": "core",
  "daemon.watch": "core",
  "daemon.stop": "core",
  "daemon.source": "core",
  "signer.status": "session",
  "signer.setKey": "session",
  "signer.connect": "session",
  "signer.nostrconnect": "session",
  "signer.logout": "session",
  "config.get": "session",
  "config.set": "session",
  "config.unset": "session",
  "profile.names": "session",
  "problem.list": "session",
  "problem.search": "session",
  "problem.tree": "session",
  "problem.show": "session",
  "problem.history": "session",
  "problem.comments": "session",
  "problem.next": "session",
  "problem.context": "session",
  "problem.claims": "session",
  "rocket.discover": "session",
  "rocket.list": "session",
  "rocket.show": "session",
  "rocket.history": "session",
  "rocket.merits": "session",
  "merit.list": "session",
  "merit.show": "session",
  "product.list": "session",
  "auction.list": "session",
  "address.list": "session",
  "problem.create": "session",
  "problem.edit": "session",
  "problem.status": "session",
  "problem.move": "session",
  "problem.maintainers": "session",
  "problem.claim": "session",
  "problem.unclaim": "session",
  "problem.withdraw": "session",
  "problem.solve": "session",
  "problem.comment": "session",
  "problem.ackClaim": "session",
  "problem.accept": "session",
  "rocket.create": "session",
  "rocket.edit": "session",
  "rocket.editors": "session",
  "rocket.applyMerit": "session",
  "merit.request": "session",
  "merit.vote": "session",
  "product.create": "session",
  "auction.create": "session",
  "address.create": "session",
  "watch": "session",
};

Deno.test("contract: the session serves every method the map declares, and no other", () => {
  const handlers = new Session(resolvePaths("/nonexistent-nostrocket-contract")).handlers();
  const declared = Object.entries(METHODS).filter(([, owner]) => owner === "session").map(([method]) => method);
  expect(Object.keys(handlers).sort()).toEqual(declared.sort());
});
