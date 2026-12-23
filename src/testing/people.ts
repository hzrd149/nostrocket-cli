/** Several people with their own daemon session on the same test relays, for tests of writes. */
import { expect } from "@std/expect";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { nsecEncode } from "applesauce-core/helpers/pointers";
import { WRITE_TIMINGS } from "../daemon/methods/ask.ts";
import { CliError, toCliError } from "../rpc/errors.ts";
import type { MethodName, Params } from "../rpc/methods.ts";
import type { DryRunResult, WriteOutcome, WriteResult } from "../rpc/types.ts";
import { type TestKey, testKey } from "./events.ts";
import { TestHome } from "./home.ts";
import type { TestRelay } from "./relay.ts";

/** The methods that publish. */
export type WriteMethod = {
  [M in MethodName]: Params<M> extends { dryRun?: boolean } ? M : never;
}[MethodName];

export class Person implements AsyncDisposable {
  private constructor(readonly key: TestKey, readonly home: TestHome) {}

  /** `signer: false` for somebody who only reads. */
  static async create(relays: TestRelay[], { key = testKey(), signer = true } = {}): Promise<Person> {
    Object.assign(WRITE_TIMINGS, { answer: 800, grace: 200, settle: 200 });
    return new Person(key, await TestHome.create(relays, { key: signer ? nsecEncode(key.secret) : "" }));
  }

  /** A write that must publish. */
  async write<M extends WriteMethod>(method: M, params: Params<M>): Promise<WriteResult & { warnings: string[] }> {
    const { result, warnings } = await this.home.call(method, params);
    const outcome = result as WriteOutcome;
    if ("dryRun" in outcome) throw new Error("it was a dry run");
    return { ...outcome, warnings };
  }

  async dryRun<M extends WriteMethod>(method: M, params: Params<M>): Promise<DryRunResult> {
    const { result } = await this.home.call(method, { ...params, dryRun: true } as Params<M>);
    if (!("dryRun" in (result as WriteOutcome))) throw new Error("it was not a dry run");
    return result as DryRunResult;
  }

  /** A call that must fail. */
  async fails<M extends MethodName>(
    method: M,
    params: Params<M>,
  ): Promise<CliError & { data: Record<string, unknown> }> {
    const error = await this.home.call(method, params).then(
      ({ result }) => new Error(`it worked: ${JSON.stringify(result)}`),
      (error) => error,
    );
    // As the RPC server does with whatever a handler throws.
    const known = toCliError(error);
    if (known.code === "INTERNAL" && !(error instanceof CliError) && String(error).includes("it worked")) throw error;
    return known as Awaited<ReturnType<Person["fails"]>>;
  }

  /** Replace what the signer returns. */
  tamper(change: (event: NostrEvent) => NostrEvent | Promise<NostrEvent>): void {
    const { session } = this.home;
    const signer = session.signer.bind(session);
    session.signer = async (ctx) => {
      const real = await signer(ctx);
      return { pubkey: real.pubkey, sign: async (template) => await change(await real.sign(template)) };
    };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.home[Symbol.asyncDispose]();
  }
}

/** A reader who starts from nothing must see this event as the problem's current revision. */
export async function expectHead(relays: TestRelay[], problem: string, id: string): Promise<void> {
  await using reader = await Person.create(relays, { signer: false });
  const { result } = await reader.home.call("problem.show", { ref: problem });
  expect([result.revision, result.unresolved, result.unverified]).toEqual([id, undefined, undefined]);
}
