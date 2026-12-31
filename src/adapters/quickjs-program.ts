import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

import type { CodeResult, CodeRun, ToolOutcome } from "./contracts.ts";

const WASM_PAGE_BYTES = 65_536;
/** What this build of QuickJS asks for when it starts. */
const INITIAL_PAGES = 256;
/** A thread that ends costs the next program about 50 ms, so most programs keep theirs. */
const REUSABLE_PAGES = 512;

class OutOfMemory extends Error {
  override readonly name = "InternalError";
  constructor() {
    super("out of memory");
  }
}

/**
 * Without memory for a text, the library writes the text to address 0, or reads an empty one from
 * there. So both throw here.
 */
const checkedVariant: typeof variant = {
  ...variant,
  importModuleLoader: async () => {
    let load = await variant.importModuleLoader();
    while ("default" in load) load = load.default;
    const loadModule = load;
    return async (options) => {
      const module = await loadModule(options);
      const malloc = module._malloc.bind(module);
      module._malloc = (size) => {
        const address = malloc(size);
        if (address === 0) throw new OutOfMemory();
        return address;
      };
      const read = module.UTF8ToString.bind(module);
      module.UTF8ToString = (address, maximum) => {
        if (address === 0) throw new OutOfMemory();
        return read(address, maximum);
      };
      return module;
    };
  },
};

let compiled: WebAssembly.Module | undefined;

/**
 * The library compiles QuickJS for every load and hands out no module, and compiling takes more CPU
 * than a small program. So the first load of a thread keeps its module for the others.
 */
const loadQuickJs = async (wasmMemory: WebAssembly.Memory) => {
  if (compiled) {
    const options = { wasmMemory, wasmModule: compiled };
    return newQuickJSWASMModuleFromVariant(newVariant(checkedVariant, options));
  }
  const { instantiate } = WebAssembly;
  const keepModule = async (source: BufferSource, imports?: WebAssembly.Imports) => {
    const loaded = await instantiate(source, imports);
    compiled = loaded.module;
    return loaded;
  };
  Object.assign(WebAssembly, { instantiate: keepModule });
  try {
    return await newQuickJSWASMModuleFromVariant(newVariant(checkedVariant, { wasmMemory }));
  } finally {
    Object.assign(WebAssembly, { instantiate });
  }
};

/**
 * Each program gets a QuickJS of its own, so nothing that an earlier program did changes how much
 * memory it has. The size of the WebAssembly memory is the limit, because this build of QuickJS
 * does not enforce `setMemoryLimit`.
 */
const newQuickJs = async (memoryBytes: number) => {
  const maximum = Math.floor(memoryBytes / WASM_PAGE_BYTES);
  if (maximum < INITIAL_PAGES) {
    throw new Error(`QuickJS needs 16 MB of memory, and the limit is ${memoryBytes} bytes`);
  }
  const memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum });
  // Only the last request counts. QuickJS first asks for more than it needs, and then for less.
  let refused = false;
  const grow = memory.grow.bind(memory);
  memory.grow = (pages) => {
    refused = true;
    const before = grow(pages);
    refused = false;
    return before;
  };
  const quickjs = await loadQuickJs(memory);
  return { quickjs, memory, wasRefused: () => refused };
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

const NOT_LOGGED = "(a value that could not be logged)";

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
    try { return JSON.stringify(value) ?? String(value); } catch (error) {
      // JSON has no text for a cycle or a BigInt. Any other error can be about memory.
      return error instanceof TypeError ? String(value) : ${JSON.stringify(NOT_LOGGED)};
    }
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

const hasMessage = (value: unknown): value is { readonly message: unknown } =>
  typeof value === "object" && value !== null && "message" in value;

const describeError = (value: unknown): string => {
  if (hasMessage(value)) {
    const name = "name" in value && typeof value.name === "string" ? value.name : "Error";
    return `${name}: ${String(value.message)}`;
  }
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "The program failed");
};

/**
 * Without memory for an error, QuickJS throws `null`, an error that has no message, or an object
 * that it cannot write as JSON.
 */
const isLost = (dumped: unknown, type: string) => {
  if (typeof dumped === "string") return type === "object";
  if (typeof dumped !== "object" || dumped === null) return dumped === null;
  return "stack" in dumped && dumped.stack === null && !hasMessage(dumped);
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

const OUT_OF_MEMORY = describeError(new OutOfMemory());

const outOfMemory = ({ memoryBytes }: CodeRun["limits"]) =>
  `${OUT_OF_MEMORY}. A program and the tool answers that it holds may use ${Math.floor(memoryBytes / 2 ** 20)} MB. Keep only the parts of each answer that you need.`;

export const tooSlow = ({ timeoutMs }: CodeRun["limits"]) =>
  `The program computed for more than ${timeoutMs / 1000} seconds`;

/**
 * Runs one program. `reusable` is false when its memory grew above 32 MB. The thread then ends,
 * because an idle one would keep that memory.
 */
export const runProgram = async (
  run: Program,
): Promise<{ readonly result: CodeResult; readonly reusable: boolean }> => {
  const { quickjs, memory, wasRefused } = await newQuickJs(run.limits.memoryBytes);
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

  const context = runtime.newContext();
  let running = 0;
  let suspended = false;
  let wake: (() => void) | undefined;

  /** An error from here could get lost, because QuickJS needs memory for it too. */
  const readLine = (line: QuickJSHandle) => {
    try {
      return context.getString(line);
    } catch (cause) {
      if (!(cause instanceof OutOfMemory)) throw cause;
      return NOT_LOGGED;
    }
  };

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

  const newText = (text: string) => {
    const handle = context.newString(text);
    // The text was copied in, and QuickJS had no memory for a string of its own.
    if (context.typeof(handle) !== "string") throw new OutOfMemory();
    return handle;
  };

  const newAnswer = (text: string) => {
    try {
      return newText(text);
    } catch (cause) {
      if (!(cause instanceof OutOfMemory)) throw cause;
      const error =
        "The tool answered, and the program has no memory left for the answer. Keep only the parts of earlier answers that you need, and wait for fewer calls at once.";
      return newText(JSON.stringify({ error }));
    }
  };

  const settle = (resolve: QuickJSHandle, text: string) => {
    const handle = newAnswer(text);
    context.unwrapResult(context.callFunction(resolve, context.undefined, handle)).dispose();
    handle.dispose();
    resolve.dispose();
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
      const text = readLine(line);
      // An empty line counts too, because each one takes memory.
      logged += Buffer.byteLength(text) + 1;
      if (logged <= run.limits.outputBytes) logs.push(text);
      else if (logs.at(-1) !== "(more output was cut)") logs.push("(more output was cut)");
    });
    context.setProp(context.global, "__callTool", callHandle);
    context.setProp(context.global, "__log", logHandle);
    context.unwrapResult(context.evalCode(prelude(run), "prelude.js")).dispose();

    // Taken before the program can replace it.
    const json = context.getProp(context.global, "JSON");
    const stringify = context.getProp(json, "stringify");

    const refusal = () => (wasRefused() ? " (the program was refused more memory)" : "");
    const outOfTime = () => computed >= run.limits.timeoutMs;
    /** The program can put code into what it throws, so reading an error counts as computing. */
    const failed = (thrown: QuickJSHandle, prefix = ""): CodeResult => {
      const dumped: unknown = slice(() => context.dump(thrown));
      const lost = isLost(dumped, context.typeof(thrown));
      const described = describeError(dumped);
      const reason =
        described === OUT_OF_MEMORY
          ? outOfMemory(run.limits)
          : `${described}${lost ? refusal() : ""}`;
      thrown.dispose();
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

    for (;;) {
      const jobs = slice(() => runtime.executePendingJobs());
      if (jobs.error) return failed(jobs.error);
      const state = context.getPromiseState(promise);
      if (state.type === "fulfilled") {
        const { value } = state;
        const written = slice(() => context.callFunction(stringify, context.undefined, value));
        if (value !== promise) value.dispose();
        if (written.error) {
          return failed(written.error, "The result could not be written as JSON. ");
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
          // Without memory, QuickJS can also drop the step that continues the program.
          error: `The program waits for something that never happens${refusal()}`,
          logs,
        };
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  };
  const result = await compute().catch((cause: unknown): CodeResult => {
    // QuickJS does not check every allocation of its own, and then ends with a trap.
    const isAboutMemory =
      cause instanceof OutOfMemory || (cause instanceof WebAssembly.RuntimeError && wasRefused());
    if (!isAboutMemory) throw cause;
    return { type: "failed", error: outOfMemory(run.limits), logs };
  });
  return { result, reusable: memory.buffer.byteLength <= REUSABLE_PAGES * WASM_PAGE_BYTES };
};
