/** How MCP tools reach the daemon: one connection per call, as every CLI command has. */
import { defaultIfEmpty, firstValueFrom, type Observable, retry, switchMap, takeUntil, timer } from "rxjs";
import { connection$ } from "../commands/follow.ts";
import { globals, pathsFor, staleWarning } from "../context.ts";
import { aborted$ } from "../reactive.ts";
import { connectDaemon } from "../rpc/connect.ts";
import { CliError } from "../rpc/errors.ts";
import type { MethodName, Params, Result } from "../rpc/methods.ts";

/** What a tool call works with. */
export interface CallContext {
  /** The command's global options: which daemon, and whether it may be started. */
  options: unknown;
  /** Aborted when the client cancels the call or goes away. */
  signal: AbortSignal;
  /** Attach a warning to the answer. */
  warn(message: string): void;
}

/** The one result of a stream, or `TIMEOUT` when the caller cancelled first. */
const answer = <T>(result$: Observable<T>, { signal }: CallContext): Promise<T> =>
  firstValueFrom(result$.pipe(
    takeUntil(aborted$(signal)),
    defaultIfEmpty(undefined),
  )).then((result) => {
    if (result === undefined) throw new CliError("TIMEOUT", "The call was cancelled");
    return result;
  });

/**
 * Call a daemon method. When the daemon is gone before it was asked anything, as in a restart, it is asked once more.
 * That repeats no write: the client says `UNCERTAIN` instead when a request to sign was sent and not answered.
 */
export const call = <M extends MethodName>(ctx: CallContext, method: M, params: Params<M>): Promise<Result<M>> =>
  answer(
    connection$(() => connectDaemon(pathsFor(ctx.options), { autostart: globals(ctx.options).autostart })).pipe(
      switchMap(async (rpc) => {
        rpc.onWarning = ctx.warn;
        const stale = await staleWarning(rpc);
        if (stale) ctx.warn(stale);
        return await rpc.call(method, params);
      }),
      retry({
        count: 1,
        delay: (error) => {
          if (!(error instanceof CliError) || error.code !== "DAEMON_UNAVAILABLE") throw error;
          return timer(200);
        },
      }),
    ),
    ctx,
  );
