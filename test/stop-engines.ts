import type { Engine } from "../src/server/engine.ts";
import type { TurnRequest, TurnResult } from "../src/server/types.ts";

const TIMEOUT_MS = 4000;

/** What an agent gives that works until its turn is stopped, such as one that is at work when KerfL quits. */
export function untilStopped({ signal }: TurnRequest): Promise<TurnResult> {
  const { promise, resolve } = Promise.withResolvers<TurnResult>();
  const stop = () => resolve({ outcome: { status: "stopped" }, nativeSessionId: "native", text: "" });
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return promise;
}

/**
 * Stops every turn of these engines, those that start when another ends too, and waits until all are over. A test file with
 * databases on disk does so before it removes them: an engine that plays the one before a restart is still at work, or
 * waits for usage, and would write to a database that is gone while a later file's tests run.
 */
export async function stopEngines(engines: Engine[]): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (let quiet = 0; quiet < 3; ) {
    if (Date.now() > deadline) throw new Error("An engine of this test file did not stop.");
    const atWork = engines.flatMap((engine) => [...engine["running"].keys()].map((id) => ({ engine, id })));
    for (const { engine, id } of atWork) engine.stop(id);
    quiet = atWork.length === 0 ? quiet + 1 : 0;
    await Bun.sleep(1);
  }
}
