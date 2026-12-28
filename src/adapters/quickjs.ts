import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";

import type { CodeResult, CodeRun, CodeRuntime } from "./contracts.ts";

let loading: Promise<QuickJSWASMModule> | undefined;
const loadModule = () => (loading ??= newQuickJSWASMModuleFromVariant(variant));

/**
 * Runs inside the sandbox before the program. The time and the random numbers repeat, because a
 * resumed program has to make the same calls again.
 */
const prelude = (run: CodeRun) => `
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
      const answer = JSON.parse(await call(server, name, JSON.stringify(args ?? {})));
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

const execute = async (quickjs: QuickJSWASMModule, run: CodeRun): Promise<CodeResult> => {
  const runtime = quickjs.newRuntime();
  const logs: Array<string> = [];
  let logged = 0;
  runtime.setMemoryLimit(run.limits.memoryBytes);
  runtime.setMaxStackSize(512 * 1024);
  // Only the time that the program itself computes counts. Waiting for a tool does not.
  let sliceEnds = Date.now() + run.limits.timeoutMs;
  let computed = 0;
  runtime.setInterruptHandler(() => run.signal.aborted || Date.now() > sliceEnds);
  const slice = <A>(work: () => A): A => {
    const started = Date.now();
    sliceEnds = started + Math.max(0, run.limits.timeoutMs - computed);
    try {
      return work();
    } finally {
      computed += Date.now() - started;
    }
  };

  const context = runtime.newContext();
  const waiting = new Set<QuickJSDeferredPromise>();
  let running = 0;
  let suspended = false;
  let wake: (() => void) | undefined;

  const settle = (
    deferred: QuickJSDeferredPromise,
    answer: { value?: unknown; error?: string },
  ) => {
    if (!context.alive || !deferred.alive) return;
    const text = JSON.stringify(answer) ?? "{}";
    const handle = context.newString(text);
    deferred.resolve(handle);
    handle.dispose();
    deferred.dispose();
    waiting.delete(deferred);
  };

  const callTool = (vm: QuickJSContext, server: string, name: string, args: string) => {
    const deferred = vm.newPromise();
    waiting.add(deferred);
    running += 1;
    void run
      .callTool({ server, name, arguments: JSON.parse(args) })
      .then(
        (outcome) => {
          // A suspended call never gets an answer in this run.
          if (outcome.type === "suspend") suspended = true;
          else if (outcome.type === "error") settle(deferred, { error: outcome.message });
          else settle(deferred, { value: outcome.value ?? null });
          return undefined;
        },
        (error: unknown) => settle(deferred, { error: describeError(error) }),
      )
      .finally(() => {
        running -= 1;
        wake?.();
      });
    return deferred.handle;
  };

  const handles: Array<QuickJSHandle> = [];
  try {
    const callHandle = context.newFunction("__callTool", (server, name, args) =>
      callTool(
        context,
        context.getString(server),
        context.getString(name),
        context.getString(args),
      ),
    );
    const logHandle = context.newFunction("__log", (line) => {
      const text = context.getString(line);
      logged += text.length;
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

    const started = slice(() =>
      context.evalCode(`(async () => {\n${run.code}\n})()`, "program.js"),
    );
    if (started.error) {
      const error = describeError(context.dump(started.error));
      started.error.dispose();
      return { type: "failed", error, logs };
    }
    const promise = started.value;
    handles.push(promise);

    const tooSlow = `The program computed for more than ${run.limits.timeoutMs / 1000} seconds`;
    const outOfTime = () => run.signal.aborted || computed >= run.limits.timeoutMs;
    for (;;) {
      const jobs = slice(() => runtime.executePendingJobs());
      if (jobs.error) {
        const error = describeError(jobs.error.context.dump(jobs.error));
        jobs.error.dispose();
        return { type: "failed", error: outOfTime() ? tooSlow : error, logs };
      }
      const state = context.getPromiseState(promise);
      if (state.type === "fulfilled") {
        const { value } = state;
        const written = slice(() => context.callFunction(stringify, context.undefined, value));
        if (value !== promise) value.dispose();
        if (written.error) {
          const reason = describeError(context.dump(written.error));
          written.error.dispose();
          return {
            type: "failed",
            error: outOfTime() ? tooSlow : `Return a value that JSON can represent. ${reason}`,
            logs,
          };
        }
        // JSON has no text for `undefined` and for functions.
        const isText = context.typeof(written.value) === "string";
        const text = isText ? context.getString(written.value) : "null";
        written.value.dispose();
        if (text.length > run.limits.outputBytes) {
          return {
            type: "failed",
            error: `The result has ${text.length} characters, and the limit is ${run.limits.outputBytes}. Return less.`,
            logs,
          };
        }
        return { type: "completed", value: JSON.parse(text), logs };
      }
      if (state.type === "rejected") {
        const error = describeError(context.dump(state.error));
        state.error.dispose();
        return { type: "failed", error: outOfTime() ? tooSlow : error, logs };
      }
      if (run.signal.aborted) return { type: "failed", error: "The program was stopped", logs };
      if (running === 0) {
        if (suspended) return { type: "suspended", logs };
        return {
          type: "failed",
          error: "The program waits for something that never happens",
          logs,
        };
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
        run.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      wake = undefined;
    }
  } finally {
    for (const deferred of waiting) if (deferred.alive) deferred.dispose();
    for (const handle of handles) if (handle.alive) handle.dispose();
    context.dispose();
    runtime.dispose();
  }
};

/** QuickJS in WebAssembly. Each program gets a new runtime with its own memory limit. */
export const quickJsRuntime = (): CodeRuntime => ({
  run: async (run) => execute(await loadModule(), run),
});
