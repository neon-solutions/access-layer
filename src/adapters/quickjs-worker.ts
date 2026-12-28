import { parentPort } from "node:worker_threads";

import type { CodeResult, CodeRun, CodeTool } from "./contracts.ts";
import { runProgram } from "./quickjs-program.ts";

export type ToWorker =
  | {
      readonly type: "run";
      readonly code: string;
      readonly tools: ReadonlyArray<CodeTool>;
      readonly seed: CodeRun["seed"];
      readonly limits: CodeRun["limits"];
    }
  | { readonly type: "value"; readonly id: number; readonly json: string }
  | { readonly type: "error"; readonly id: number; readonly message: string }
  | { readonly type: "suspend"; readonly id: number };

export type FromWorker =
  | { readonly type: "computing"; readonly leftMs: number | undefined }
  | {
      readonly type: "call";
      readonly id: number;
      readonly server: string;
      readonly name: string;
      readonly json: string;
    }
  | { readonly type: "done"; readonly result: CodeResult };

if (!parentPort) throw new Error("This file is the entry of a worker thread");
const port = parentPort;
const send = (message: FromWorker) => port.postMessage(message);

type Outcome = Awaited<ReturnType<CodeRun["callTool"]>>;
const waiting = new Map<number, (outcome: Outcome) => void>();
let calls = 0;
/** A program can start calls faster than the server answers them, so the others wait here. */
const CALLS_AT_ONCE = 50;
const queue = new Array<Extract<FromWorker, { type: "call" }>>();
const sendCalls = () => {
  const free = CALLS_AT_ONCE - (waiting.size - queue.length);
  for (const call of queue.splice(0, Math.max(0, free))) send(call);
};

/**
 * One program at a time. The thread that started this one takes care of that. A failure of QuickJS
 * itself ends this thread, because its WebAssembly module can be broken after that.
 */
port.on("message", async (message: ToWorker) => {
  if (message.type !== "run") {
    const answer = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.type === "value") answer?.({ type: "result", value: JSON.parse(message.json) });
    else if (message.type === "error") answer?.({ type: "error", message: message.message });
    else answer?.({ type: "suspend" });
    return sendCalls();
  }
  const result = await runProgram({
    ...message,
    onCompute: (leftMs) => send({ type: "computing", leftMs }),
    callTool: ({ server, name, arguments: args }) =>
      new Promise((resolve) => {
        calls += 1;
        waiting.set(calls, resolve);
        queue.push({ type: "call", id: calls, server, name, json: JSON.stringify(args) });
        sendCalls();
      }),
  });
  // The next program can belong to another agent, so nothing of this one may be left. Late answers
  // would otherwise send the calls that still wait.
  waiting.clear();
  queue.length = 0;
  send({ type: "done", result });
});
