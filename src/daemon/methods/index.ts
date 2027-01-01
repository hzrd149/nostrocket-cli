import type { Handlers } from "../main.ts";
import { reading } from "../freshness.ts";
import type { SessionControl } from "../session.ts";
import { configHandlers } from "./config.ts";
import { cacheHandlers } from "./cache.ts";
import { meritWriteHandlers } from "./merit-write.ts";
import { problemHandlers } from "./problem.ts";
import { problemWriteHandlers } from "./problem-write.ts";
import { profileHandlers } from "./profile.ts";
import { rocketHandlers } from "./rocket.ts";
import { rocketWriteHandlers } from "./rocket-write.ts";
import { signerHandlers } from "./signer.ts";
import { watchHandlers } from "./watch.ts";
import { workflowHandlers } from "./workflow.ts";
import { withdrawalHandlers } from "./withdraw.ts";
import { writing } from "./write.ts";

/**
 * Every handler the session serves. A group is a function of `SessionAccess` returning its part of the table; only the
 * two groups here that change the session itself take `SessionControl`.
 */
export function sessionHandlers(session: SessionControl): Handlers {
  return {
    ...signerHandlers(session),
    ...configHandlers(session),
    ...cacheHandlers(session),
    ...profileHandlers(session),
    ...reading({ ...problemHandlers(session), ...rocketHandlers(session) }),
    ...writing({
      ...problemWriteHandlers(session),
      ...workflowHandlers(session),
      ...withdrawalHandlers(session),
      ...rocketWriteHandlers(session),
      ...meritWriteHandlers(session),
    }),
    ...watchHandlers(session),
  };
}
