import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  Scope,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";

import type { CodeResult, CodeRun, ToolOutcome } from "./contracts.ts";

const WASM_PAGE_BYTES = 65_536;
/** What this build of QuickJS asks for when it starts. */
const INITIAL_PAGES = 256;

interface Sandbox {
  readonly memoryBytes: number;
  readonly quickjs: Promise<QuickJSWASMModule>;
  /** The memory could not grow. QuickJS writes to a wrong address when it then copies a text. */
  full: boolean;
}

/**
 * The size of the WebAssembly memory is the limit, because this build of QuickJS does not enforce
 * `setMemoryLimit`.
 */
const newSandbox = (memoryBytes: number): Sandbox => {
  const wasmMemory = new WebAssembly.Memory({
    initial: INITIAL_PAGES,
    maximum: Math.floor(memoryBytes / WASM_PAGE_BYTES),
  });
  const grow = wasmMemory.grow.bind(wasmMemory);
  wasmMemory.grow = (pages) => {
    try {
      return grow(pages);
    } catch (cause) {
      sandbox.full = true;
      throw cause;
    }
  };
  const quickjs = newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
  const sandbox: Sandbox = { memoryBytes, quickjs, full: false };
  return sandbox;
};

/** One for all programs of a thread, until one of them fills it. */
let current: Sandbox | undefined;
const sandboxFor = (memoryBytes: number) => {
  if (!current || current.full || current.memoryBytes !== memoryBytes) {
    current = newSandbox(memoryBytes);
  }
  return current;
};

export type Program = Pick<CodeRun, "code" | "tools" | "seed" | "limits"> & {
  /** `json` has at most `MAX_ARGUMENT_CHARACTERS`. */
  readonly callTool: (call: {
    readonly server: string;
    readonly name: string;
    readonly json: string;
  }) => Promise<ToolOutcome>;
  /** Runs before and after the program computes. It gets the time that is left. */
  readonly onCompute: (leftMs: number | undefined) => void;
};

/**
 * Runs inside the sandbox before the program. The time and the random numbers repeat, because a
 * resumed program has to make the same calls again.
 */
const prelude = (run: Program) => `
"use strict";
(() => {
  const now = ${JSON.stringify(run.seed.now)};
  let state = ${JSON.stringify(run.seed.random >>> 0)};
  const RealDate = Date;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args) => args.length === 0 ? new target(now) : new target(...args),
    apply: () => new RealDate(now).toString(),
    get: (target, key) => key === "now" ? () => now : target[key],
  });
  RealDate.prototype.constructor = globalThis.Date;
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const call = globalThis.__callTool;
  const deferred = Promise.withResolvers.bind(Promise);
  const log = globalThis.__log;
  delete globalThis.__callTool;
  delete globalThis.__log;
  const show = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack ? value.name + ": " + value.message : String(value);
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  };
  const write = (...values) => log(values.map(show).join(" "));
  globalThis.console = { log: write, info: write, warn: write, error: write, debug: write };
  const names = ${JSON.stringify(run.tools)};
  const tools = Object.create(null);
  for (const { server, name } of names) {
    tools[server] ??= Object.create(null);
    tools[server][name] = async (args = {}) => {
      // JSON has no text for a function.
      const { promise, resolve } = deferred();
      call(server, name, JSON.stringify(args) ?? "null", resolve);
      const answer = JSON.parse(await promise);
      if (answer.error !== undefined) throw new Error(answer.error);
      return answer.value;
    };
  }
  const missing = (path, target) => new Proxy(target, {
    get: (object, key) => {
      if (typeof key === "symbol" || key in object || key === "then") return object[key];
      throw new Error("There is no " + path + "." + key + ", or no grant allows it. Use search to list what you may call.");
    },
  });
  for (const server of Object.keys(tools)) tools[server] = missing("tools." + server, Object.freeze(tools[server]));
  globalThis.tools = missing("tools", tools);
})();
`;

const describeError = (value: unknown): string => {
  if (typeof value === "object" && value !== null && "message" in value) {
    const name = "name" in value && typeof value.name === "string" ? value.name : "Error";
    return `${name}: ${String(value.message)}`;
  }
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "The program failed");
};

/** The arguments of one call, and of all calls that are on their way. */
export const MAX_ARGUMENT_CHARACTERS = 2_000_000;

const checkSize = (args: string) => {
  if (args.length > MAX_ARGUMENT_CHARACTERS) {
    throw new Error(
      `The arguments have ${args.length} characters, and the limit is ${MAX_ARGUMENT_CHARACTERS}`,
    );
  }
};

export const tooSlow = ({ timeoutMs }: CodeRun["limits"]) =>
  `The program computed for more than ${timeoutMs / 1000} seconds`;

/**
 * Runs one program in a new QuickJS runtime. `intact` is false when the program filled the memory
 * or QuickJS broke during the cleanup, so that nothing else runs in this thread.
 */
export const runProgram = async (
  run: Program,
): Promise<{ readonly result: CodeResult; readonly intact: boolean }> => {
  const sandbox = sandboxFor(run.limits.memoryBytes);
  const quickjs = await sandbox.quickjs;
  const runtime = quickjs.newRuntime();
  const logs: Array<string> = [];
  let logged = 0;
  runtime.setMaxStackSize(512 * 1024);
  // Only the time that the program itself computes counts. Waiting for a tool does not.
  let sliceEnds = Date.now() + run.limits.timeoutMs;
  let computed = 0;
  runtime.setInterruptHandler(() => Date.now() > sliceEnds);
  const slice = <A>(work: () => A): A => {
    const started = Date.now();
    const left = Math.max(0, run.limits.timeoutMs - computed);
    sliceEnds = started + left;
    run.onCompute(left);
    try {
      return work();
    } finally {
      computed += Date.now() - started;
      run.onCompute(undefined);
    }
  };

  // In quickjs-emscripten 0.32, growing WebAssembly memory during executePendingJobs
  // detaches its context pointer view. It then creates another context on this runtime.
  const contexts = new Scope();
  const createContext = runtime.newContext.bind(runtime);
  runtime.newContext = (options) => contexts.manage(createContext(options));
  const context = runtime.newContext();
  const waiting = new Set<QuickJSHandle>();
  let running = 0;
  let suspended = false;
  let wake: (() => void) | undefined;

  /** Answers that the program did not get yet. */
  const inOrder = new Map<number, () => void>();
  const unordered: Array<() => void> = [];
  let position = 0;
  /**
   * One answer at a time, because the program could run in another order when two of them come
   * together.
   */
  const nextAnswer = () => {
    const answer = inOrder.get(position);
    if (!answer) return unordered.shift();
    inOrder.delete(position);
    position += 1;
    return answer;
  };

  const settle = (resolve: QuickJSHandle, text: string) => {
    if (!context.alive || !resolve.alive) return;
    const handle = context.newString(text);
    context.unwrapResult(context.callFunction(resolve, context.undefined, handle)).dispose();
    handle.dispose();
    resolve.dispose();
    waiting.delete(resolve);
  };

  const callTool = (server: string, name: string, args: string, resolver: QuickJSHandle) => {
    // It throws at once. An error that came later could overtake an answer when the program resumes.
    checkSize(args);
    // A program can replace `JSON.stringify`, so this can throw, or `1e20` becomes 21 characters.
    const json = JSON.stringify(JSON.parse(args));
    checkSize(json);
    // newPromise() in 0.32 can lose its handles when WebAssembly memory grows. The
    // guest creates the promise and lends us its resolver for the duration of this call.
    const resolve = resolver.dup();
    waiting.add(resolve);
    running += 1;
    void run
      .callTool({ server, name, json })
      .catch((error: unknown) => ({ type: "error" as const, message: describeError(error) }))
      .then((outcome) => {
        // A suspended call never gets an answer in this run.
        if (outcome.type === "suspend") {
          suspended = true;
          return undefined;
        }
        const text =
          outcome.type === "error"
            ? JSON.stringify({ error: outcome.message })
            : `{"value":${outcome.json}}`;
        const answer = () => settle(resolve, text);
        if ("position" in outcome && outcome.position !== undefined) {
          inOrder.set(outcome.position, answer);
        } else unordered.push(answer);
        return undefined;
      })
      .finally(() => {
        running -= 1;
        wake?.();
      });
  };

  const handles: Array<QuickJSHandle> = [];
  const compute = async (): Promise<CodeResult> => {
    const callHandle = context.newFunction("__callTool", (server, name, args, resolve) =>
      callTool(
        context.getString(server),
        context.getString(name),
        context.getString(args),
        resolve,
      ),
    );
    const logHandle = context.newFunction("__log", (line) => {
      const text = context.getString(line);
      // An empty line counts too, because each one takes memory.
      logged += Buffer.byteLength(text) + 1;
      if (logged <= run.limits.outputBytes) logs.push(text);
      else if (logs.at(-1) !== "(more output was cut)") logs.push("(more output was cut)");
    });
    handles.push(callHandle, logHandle);
    context.setProp(context.global, "__callTool", callHandle);
    context.setProp(context.global, "__log", logHandle);
    context.unwrapResult(context.evalCode(prelude(run), "prelude.js")).dispose();

    // Taken before the program can replace it.
    const json = context.getProp(context.global, "JSON");
    const stringify = context.getProp(json, "stringify");
    handles.push(json, stringify);

    const outOfTime = () => computed >= run.limits.timeoutMs;
    /** The program can put code into what it throws, so reading an error counts as computing. */
    const failed = (thrown: QuickJSHandle, prefix = ""): CodeResult => {
      const thrownText = slice(() => describeError(context.dump(thrown)));
      thrown.dispose();
      // Without memory for an error object, QuickJS throws `null`.
      const reason =
        sandbox.full && thrownText === "null" ? "InternalError: out of memory" : thrownText;
      const error = outOfTime() ? tooSlow(run.limits) : `${prefix}${reason}`;
      const bytes = Buffer.from(error).subarray(0, run.limits.outputBytes);
      // `stream` leaves out a character that the limit cuts in two.
      return { type: "failed", error: new TextDecoder().decode(bytes, { stream: true }), logs };
    };

    const started = slice(() =>
      context.evalCode(`(async () => {\n${run.code}\n})()`, "program.js"),
    );
    if (started.error) return failed(started.error);
    const promise = started.value;
    handles.push(promise);

    for (;;) {
      const jobs = slice(() => runtime.executePendingJobs());
      if (jobs.error) return failed(jobs.error);
      const state = context.getPromiseState(promise);
      if (state.type === "fulfilled") {
        const { value } = state;
        const written = slice(() => context.callFunction(stringify, context.undefined, value));
        if (value !== promise) value.dispose();
        if (written.error) {
          return failed(written.error, "Return a value that JSON can represent. ");
        }
        // JSON has no text for `undefined` and for functions.
        const isText = context.typeof(written.value) === "string";
        const text = isText ? context.getString(written.value) : "null";
        written.value.dispose();
        const size = Buffer.byteLength(text);
        if (size > run.limits.outputBytes) {
          return {
            type: "failed",
            error: `The result has ${size} bytes, and the limit is ${run.limits.outputBytes}. Return less.`,
            logs,
          };
        }
        return { type: "completed", value: JSON.parse(text), logs };
      }
      if (state.type === "rejected") return failed(state.error);
      const answer = nextAnswer();
      if (answer) {
        answer();
        continue;
      }
      if (running === 0) {
        if (inOrder.size > 0) {
          const error =
            "The program made other calls than in its first run, so it was stopped. Check which calls took effect before you run it again.";
          return { type: "failed", error, logs };
        }
        if (suspended) return { type: "suspended", logs };
        return {
          type: "failed",
          error: "The program waits for something that never happens",
          logs,
        };
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  };
  // A WebAssembly trap rejects compute itself. Let the worker exit in that case.
  // Calling back into a broken runtime to free it can trigger a second trap.
  const result = await compute();
  try {
    for (const resolve of waiting) if (resolve.alive) resolve.dispose();
    for (const handle of handles) if (handle.alive) handle.dispose();
    contexts.dispose();
    runtime.dispose();
    return { result, intact: !sandbox.full };
  } catch {
    return { result, intact: false };
  }
};
