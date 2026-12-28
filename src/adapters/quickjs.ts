import { Worker } from "node:worker_threads";

import type { CodeResult, CodeRun, CodeRuntime } from "./contracts.ts";
import { tooSlow } from "./quickjs-program.ts";
import { workerSource } from "./quickjs-worker-source.ts";
import type { FromWorker, ToWorker } from "./quickjs-worker.ts";

/** Threads that stay ready for the next program. */
const IDLE_WORKERS = 4;
/** Each one takes about 20 MB. */
const MAX_WORKERS = 32;
/** What a program gets to end by itself, before its thread is ended. */
const GRACE_MS = 500;

const startWorker = () =>
  new Worker(
    workerSource === undefined
      ? new URL("./quickjs-worker.ts", import.meta.url)
      : new URL(`data:text/javascript;base64,${workerSource}`),
    // A program that got out of QuickJS would find no settings of the server here.
    { env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } },
  );

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Runs a program on a worker, and says whether the worker can take another one. */
const runOn = (worker: Worker, run: CodeRun) =>
  new Promise<{ readonly result: CodeResult; readonly reusable: boolean }>((resolve) => {
    let deadline: NodeJS.Timeout | undefined;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Threads have no origin.
    const send = (message: ToWorker) => worker.postMessage(message);
    const finish = (result: CodeResult, reusable: boolean) => {
      clearTimeout(deadline);
      // Without a name, this would also remove listeners that Node.js needs itself.
      for (const event of ["message", "error", "exit"]) worker.removeAllListeners(event);
      run.signal.removeEventListener("abort", onAbort);
      resolve({ result, reusable });
    };
    const fail = (error: string) => finish({ type: "failed", error, logs: [] }, false);
    const onAbort = () => fail("The program was stopped");

    const answer = async (call: Extract<FromWorker, { type: "call" }>) => {
      const { id, server, name, json } = call;
      try {
        const outcome = await run.callTool({ server, name, arguments: JSON.parse(json) });
        if (outcome.type === "suspend") send({ type: "suspend", id });
        else if (outcome.type === "error") send({ type: "error", id, message: outcome.message });
        else send({ type: "value", id, json: JSON.stringify(outcome.value ?? null) });
      } catch (cause) {
        send({ type: "error", id, message: messageOf(cause) });
      }
    };

    worker.on("message", (message: FromWorker) => {
      if (message.type === "done") return finish(message.result, true);
      if (message.type === "call") return void answer(message);
      clearTimeout(deadline);
      if (message.leftMs === undefined) return;
      // QuickJS checks its limit between instructions, and one call of a built-in function such
      // as `indexOf` can take forever.
      deadline = setTimeout(() => {
        // When this thread was busy, the message that the program ended is still in the queue.
        deadline = setTimeout(() => fail(tooSlow(run.limits)), 50);
      }, message.leftMs + GRACE_MS);
    });
    worker.on("error", (cause) => fail(`The sandbox failed: ${messageOf(cause)}`));
    worker.on("exit", () => fail("The sandbox ended"));
    if (run.signal.aborted) return onAbort();
    run.signal.addEventListener("abort", onAbort);
    const { code, tools, seed, limits } = run;
    send({ type: "run", code, tools, seed, limits });
  });

/**
 * QuickJS in WebAssembly, in threads of its own. A program that never ends stops with its thread,
 * and the server keeps answering.
 */
export const quickJsRuntime = (): CodeRuntime => {
  const idle: Array<Worker> = [];
  let running = 0;
  return {
    run: async (run) => {
      if (running >= MAX_WORKERS) {
        const error = "Too many programs run at the moment. Try again in a few seconds.";
        return { type: "failed", error, logs: [] };
      }
      running += 1;
      const worker = idle.pop() ?? startWorker();
      worker.ref();
      try {
        const { result, reusable } = await runOn(worker, run);
        if (reusable && idle.length < IDLE_WORKERS) {
          // An idle thread does not keep the process alive, and one that ends is not used again.
          worker.unref();
          const forget = () => {
            const at = idle.indexOf(worker);
            if (at !== -1) idle.splice(at, 1);
          };
          worker.once("error", forget);
          worker.once("exit", forget);
          idle.push(worker);
        } else {
          void worker.terminate();
        }
        return result;
      } finally {
        running -= 1;
      }
    },
  };
};
