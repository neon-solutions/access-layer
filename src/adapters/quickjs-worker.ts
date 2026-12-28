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
  | { readonly type: "done"; readonly result: CodeResult; readonly reusable: boolean };

if (!parentPort) throw new Error("This file is the entry of a worker thread");
const port = parentPort;
const send = (message: FromWorker) => port.postMessage(message);

type Outcome = Awaited<ReturnType<CodeRun["callTool"]>>;
interface Call {
  readonly message: Extract<FromWorker, { type: "call" }>;
  readonly answer: (outcome: Outcome) => void;
}
let calls = 0;

/**
 * A program can start calls faster than the server answers them, and each one takes memory of the
 * server. So only this many calls and characters are on their way, and the others wait here.
 */
const CALLS_AT_ONCE = 50;
const MAX_CHARACTERS = 2_000_000;
const queue = new Array<Call>();
const open = new Map<number, Call>();
let openCharacters = 0;
const sendCalls = () => {
  for (let [next] = queue; next && open.size < CALLS_AT_ONCE; [next] = queue) {
    if (openCharacters + next.message.json.length > MAX_CHARACTERS) return;
    queue.shift();
    open.set(next.message.id, next);
    openCharacters += next.message.json.length;
    send(next.message);
  }
};
const close = (id: number) => {
  const call = open.get(id);
  if (!open.delete(id) || !call) return undefined;
  openCharacters -= call.message.json.length;
  return call.answer;
};

/**
 * One program at a time. The thread that started this one takes care of that. A failure of QuickJS
 * itself ends this thread, because its WebAssembly module can be broken after that.
 */
port.on("message", async (message: ToWorker) => {
  if (message.type !== "run") {
    const answer = close(message.id);
    if (message.type === "value") answer?.({ type: "result", json: message.json });
    else if (message.type === "error") answer?.({ type: "error", message: message.message });
    else answer?.({ type: "suspend" });
    return sendCalls();
  }
  const { result, intact: reusable } = await runProgram({
    ...message,
    onCompute: (leftMs) => send({ type: "computing", leftMs }),
    callTool: ({ server, name, arguments: args }) =>
      new Promise((resolve) => {
        const json = JSON.stringify(args);
        if (json.length > MAX_CHARACTERS) {
          const reason = `The arguments have ${json.length} characters, and the limit is ${MAX_CHARACTERS}`;
          return resolve({ type: "error", message: reason });
        }
        calls += 1;
        queue.push({ message: { type: "call", id: calls, server, name, json }, answer: resolve });
        sendCalls();
      }),
  });
  const unsent = queue.length;
  // The next program can belong to another agent, so nothing of this one may be left. Late answers
  // would otherwise send the calls that still wait.
  open.clear();
  openCharacters = 0;
  queue.length = 0;
  if (result.type === "completed" && unsent > 0) {
    const error = `The program ended before ${unsent} of its tool calls were sent. The others were sent. Await every call.`;
    return send({ type: "done", result: { type: "failed", error, logs: result.logs }, reusable });
  }
  send({ type: "done", result, reusable });
});
