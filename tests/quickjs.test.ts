import { expect, test } from "vitest";

import type { CodeRun, ToolOutcome } from "../src/adapters/contracts.ts";
import { quickJsRuntime } from "../src/adapters/quickjs.ts";

const runtime = quickJsRuntime();

const run = (
  code: string,
  callTool: CodeRun["callTool"] = async () => ({ type: "result", value: null }),
  options: Partial<CodeRun> = {},
) =>
  runtime.run({
    code,
    tools: [
      { server: "math", name: "add" },
      { server: "math", name: "slow-sum" },
    ],
    callTool,
    seed: { now: 1_800_000_000_000, random: 7 },
    limits: { timeoutMs: 500, memoryBytes: 16 * 1024 * 1024, outputBytes: 10_000 },
    signal: new AbortController().signal,
    ...options,
  });

const add: CodeRun["callTool"] = async ({ arguments: args }) => {
  const { a, b } = Object(args);
  return { type: "result", value: { sum: Number(a) + Number(b) } };
};

test("a program calls tools, in parallel too, and returns a value", async () => {
  const result = await run(
    `const all = await Promise.all([1, 2, 3].map((a) => tools.math.add({ a, b: 1 })));
     console.log("sums", all);
     return all.map(({ sum }) => sum);`,
    add,
  );
  expect(result).toEqual({
    type: "completed",
    value: [2, 3, 4],
    logs: ['sums [{"sum":2},{"sum":3},{"sum":4}]'],
  });
});

test("names with dashes work, and a program can return nothing", async () => {
  const result = await run(`await tools.math["slow-sum"]({ a: 1 });`, add);
  expect(result).toMatchObject({ type: "completed", value: null });
});

test("a failed tool throws an error that the program can catch", async () => {
  const fail: CodeRun["callTool"] = async () => ({ type: "error", message: "no such row" });
  expect(await run(`return await tools.math.add({}).catch((e) => e.message)`, fail)).toMatchObject({
    type: "completed",
    value: "no such row",
  });
  expect(await run(`await tools.math.add({})`, fail)).toMatchObject({
    type: "failed",
    error: "Error: no such row",
  });
});

test("an unknown tool names itself in the error", async () => {
  const result = await run(`return await tools.math.divide({})`);
  expect(result).toMatchObject({ type: "failed" });
  expect(result.type === "failed" && result.error).toContain("tools.math.divide");
});

test("a suspended call stops the program after the other calls finished", async () => {
  const answered: Array<string> = [];
  const result = await run(
    `const [first] = await Promise.all([tools.math.add({ a: 1, b: 1 }), tools.math["slow-sum"]({})]);
     return first;`,
    async (call): Promise<ToolOutcome> => {
      if (call.name === "slow-sum") return { type: "suspend" };
      await new Promise((resolve) => setTimeout(resolve, 20));
      answered.push(call.name);
      return add(call);
    },
  );
  expect(result.type).toBe("suspended");
  expect(answered).toEqual(["add"]);
});

test("time and random numbers repeat for the same seed", async () => {
  const code = `return [Date.now(), new Date().toISOString(), Math.random(), Math.random()];`;
  const first = await run(code);
  expect(first).toEqual(await run(code));
  expect(first).toMatchObject({
    value: [1_800_000_000_000, "2027-01-15T08:00:00.000Z", expect.any(Number), expect.any(Number)],
  });
  const other = await run(code, undefined, { seed: { now: 1, random: 8 } });
  expect(other).not.toEqual(first);
});

test("limits end a program that loops, waits forever, or uses too much memory", async () => {
  expect(await run(`while (true) {}`)).toMatchObject({ type: "failed" });
  expect(await run(`await new Promise(() => {})`)).toMatchObject({
    type: "failed",
    error: "The program waits for something that never happens",
  });
  expect(
    await run(`const all = []; while (true) all.push("x".repeat(100000) + all.length);`),
  ).toMatchObject({ type: "failed" });
  expect(await run(`return "x".repeat(20000)`)).toMatchObject({ type: "failed" });
  // The next program is not affected.
  expect(await run(`return 1`)).toMatchObject({ type: "completed", value: 1 });
});

test("a built-in function that never returns ends too, and blocks nobody", async () => {
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 10);
  const endless = run("return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1)");
  const [stopped, other] = await Promise.all([endless, run("return 1")]);
  clearInterval(timer);
  expect(stopped).toMatchObject({
    type: "failed",
    error: "The program computed for more than 0.5 seconds",
  });
  expect(other).toMatchObject({ type: "completed", value: 1 });
  expect(ticks).toBeGreaterThan(20);
});

test("a program stops when its caller goes away", async () => {
  const caller = new AbortController();
  const waiting = run("return await tools.math.add({})", () => new Promise(() => {}), {
    signal: caller.signal,
  });
  setTimeout(() => caller.abort(), 50);
  expect(await waiting).toMatchObject({ type: "failed", error: "The program was stopped" });
});

test("the sandbox has no network, file system or host process", async () => {
  const result = await run(
    `return ["fetch", "process", "require", "XMLHttpRequest", "WebSocket", "__callTool", "__log", "Buffer", "setTimeout"]
       .filter((name) => name in globalThis)`,
  );
  expect(result).toMatchObject({ type: "completed", value: [] });
  const escape = await run(`return await tools.math.add.constructor("return typeof process")()`);
  expect(escape).toMatchObject({ type: "completed", value: "undefined" });
});

test("a result that is not JSON is an error with a reason", async () => {
  expect(await run(`return { id: 10n };`)).toMatchObject({
    type: "failed",
    error: expect.stringMatching(/JSON can represent.*bigint/iu),
  });
  expect(await run(`const all = {}; all.self = all; return all;`)).toMatchObject({
    type: "failed",
    error: expect.stringMatching(/JSON can represent.*circular/iu),
  });
});

test("a syntax error is reported", async () => {
  expect(await run(`return (`)).toMatchObject({
    type: "failed",
    error: expect.stringContaining("SyntaxError"),
  });
});
