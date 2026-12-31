import { expect, test } from "vitest";

import type { CodeRun, ToolOutcome } from "../src/adapters/contracts.ts";
import { runProgram } from "../src/adapters/quickjs-program.ts";
import { quickJsRuntime } from "../src/adapters/quickjs.ts";

const runtime = quickJsRuntime();

const run = (
  code: string,
  callTool: CodeRun["callTool"] = async () => ({ type: "result", json: "null" }),
  options: Partial<CodeRun> = {},
  on = runtime,
) =>
  on.run({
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
  return { type: "result", json: JSON.stringify({ sum: Number(a) + Number(b) }) };
};

const NOT_LOGGED = "(a value that could not be logged)";

test("a program goes on after WebAssembly memory grows", async () => {
  let sent = 0;
  const program = (code: string) =>
    runProgram({
      code,
      tools: [
        { server: "math", name: "add" },
        { server: "math", name: "slow-sum" },
      ],
      callTool: ({ server, name, json }) => {
        sent += 1;
        return add({ server, name, arguments: JSON.parse(json) });
      },
      seed: { now: 1_800_000_000_000, random: 7 },
      limits: { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 },
      onCompute: () => {},
    });

  // Both the tool list and the pending promises affect which allocation first grows the memory.
  expect(await program("for (let a = 0; a < 12000; a++) tools.math.add({ a, b: 1 });")).toEqual({
    result: { type: "completed", value: null, logs: [] },
    reusable: true,
  });
  expect(sent).toBe(12_000);
  // An idle thread keeps at most 32 MB.
  for (const [length, reusable] of [
    [24_000_000, true],
    [32_000_000, false],
  ] as const) {
    expect(await program(`await null; return "x".repeat(${length}).length;`)).toEqual({
      result: { type: "completed", value: length, logs: [] },
      reusable,
    });
  }
  expect(await program("return await tools.math.add({ a: 1, b: 2 });")).toEqual({
    result: { type: "completed", value: { sum: 3 }, logs: [] },
    reusable: true,
  });
});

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

test("answers with a position arrive in that order, one at a time", async () => {
  // Each answer starts two more steps, which would mix when two answers came together.
  const code = `const seen = [];
    await Promise.all([0, 1, 2].map(async (a) => {
      await tools.math.add({ a });
      seen.push("got " + a);
      await null;
      seen.push("used " + a);
    }));
    return seen;`;
  const inOrder = await run(code, async ({ arguments: args }) => ({
    type: "result",
    json: "null",
    position: 2 - Number(Object(args).a),
  }));
  expect(inOrder).toMatchObject({
    type: "completed",
    value: ["got 2", "used 2", "got 1", "used 1", "got 0", "used 0"],
  });
});

test("a program that does not make the expected calls is stopped", async () => {
  const result = await run(`return await tools.math.add({ a: 1, b: 1 });`, async () => ({
    type: "result",
    json: "2",
    position: 1,
  }));
  expect(result).toMatchObject({ type: "failed" });
  expect(result.type === "failed" && result.error).toContain("other calls than in its first run");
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

test("a program gets no more memory than its limit, whatever it fills", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 };
  // Each one ends by itself above the limit.
  const programs = [
    "for (let i = 0; i < 100; i += 1) all.push(new Uint8Array(1_000_000).fill(1));",
    "for (let i = 0; i < 1000; i += 1) all.push('x'.repeat(100_000) + i);",
    "for (let i = 0; i < 20; i += 1) all.push(new Array(1_000_000).fill(1));",
    "for (let i = 0; i < 2_000_000; i += 1) all.push({ i });",
    "all.push(new Uint8Array(100_000_000));",
  ];
  for (const fill of programs) {
    expect(await run(`const all = []; ${fill} return all.length;`, undefined, { limits })).toEqual({
      type: "failed",
      error: expect.stringMatching(/out of memory|refused more memory/u),
      logs: [],
    });
  }
  const below = "return new Uint8Array(30_000_000).fill(1).length;";
  expect(await run(below, undefined, { limits })).toMatchObject({ value: 30_000_000 });
});

test("how much memory a program has does not depend on the programs before it", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 };
  const allocate = (bytes: number, on = runtime) =>
    run(`return new Uint8Array(${bytes}).length;`, undefined, { limits }, on);
  for (const bytes of [40_000_000, 58_000_000, 60_000_000, 61_694_400, 64_000_000]) {
    const alone = await allocate(bytes, quickJsRuntime());
    for (const before of [1000, 45_000_000, 59_000_000, 100_000_000]) {
      await allocate(before);
      expect(await allocate(bytes)).toEqual(alone);
    }
  }
});

test("a program can catch that its memory is full", async () => {
  for (const bytes of [100_000_000, 2_147_483_647]) {
    const result = await run(
      `try { new Uint8Array(${bytes}); } catch (error) { return error.message; }`,
    );
    expect(result).toEqual({ type: "completed", value: "out of memory", logs: [] });
  }
});

test("a program that cannot go on after a tool answer hears about memory", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 };
  const failed = { type: "failed", error: expect.stringMatching(/memory/u), logs: ["before"] };
  const errors = new Set<string>();
  // It happens in a range of about 50 bytes, which moves with the text of the program.
  for (let held = 61_676_200; held <= 61_677_600; held += 16) {
    const result = await run(
      `console.log("before"); globalThis.held = new Uint8Array(${held}); globalThis.all = [];
       for (let i = 0; i < 200; i += 1) all.push({ a: 1 });
       return tools.math.add({});`,
      async () => ({ type: "result", json: "42" }),
      { limits },
    );
    expect([{ type: "completed", value: 42, logs: ["before"] }, failed]).toContainEqual(result);
    if (result.type === "failed") errors.add(result.error);
  }
  expect([...errors]).toContain(
    "The program waits for something that never happens (the program was refused more memory)",
  );
});

test("a refused request for memory does not change what later errors say", async () => {
  const refused = "try { new Uint8Array(100_000_000); } catch {}";
  expect(await run(`${refused} throw "bad input";`)).toMatchObject({ error: "bad input" });
  expect(await run(`${refused} throw { code: 5 };`)).toMatchObject({ error: '{"code":5}' });
  expect(await run(`${refused} throw new Error();`)).toMatchObject({ error: "Error: " });
  const own = await run(`${refused} throw { stack: [], code: 5 };`);
  expect(own).toMatchObject({ error: '{"stack":[],"code":5}' });
});

test("a thrown object that is too large to report says that memory was refused", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 };
  const code = `console.log("before"); throw { message: "x".repeat(30_000_000) };`;
  expect(await run(code, undefined, { limits })).toEqual({
    type: "failed",
    error: "[object Object] (the program was refused more memory)",
    logs: ["before"],
  });
});

test("a value that cannot be logged is named in the logs and does not end the program", async () => {
  const errors = ["null", "{ get message() { throw null; } }", "new Error('no')"];
  for (const error of errors) {
    expect(await run(`console.log({ toJSON() { throw ${error}; } }); return 42;`)).toEqual({
      type: "completed",
      value: 42,
      logs: [NOT_LOGGED],
    });
  }
  const code = "const all = {}; all.self = all; console.log(all, { id: 10n }); return 42;";
  expect(await run(code)).toMatchObject({ value: 42, logs: ["[object Object] [object Object]"] });
});

test("a limit below what QuickJS needs to start is an error", async () => {
  const limits = { timeoutMs: 500, memoryBytes: 8 * 1024 * 1024, outputBytes: 10_000 };
  expect(await run("return 1", undefined, { limits })).toMatchObject({
    type: "failed",
    error: expect.stringContaining("QuickJS needs 16 MB of memory"),
  });
});

test("a program can catch that a tool answer does not fit, and keeps its logs", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 };
  const answer: CodeRun["callTool"] = async () => ({
    type: "result",
    json: JSON.stringify("x".repeat(1_900_000)),
  });
  // It fits up to 52 MB. At 55 MB its text fits, and what `JSON.parse` makes of it does not.
  for (let megabytes = 40; megabytes <= 61; megabytes += 3) {
    const result = await run(
      `console.log("before");
       const held = new Uint8Array(${megabytes} * 1_000_000);
       const got = await tools.math.add({}).then((text) => text.length, (error) => error.message);
       return [held.length, got];`,
      answer,
      { limits },
    );
    const noMemory =
      "The tool answered, and the program has no memory left for the answer. Keep only the parts of earlier answers that you need, and wait for fewer calls at once.";
    const got = megabytes <= 52 ? 1_900_000 : megabytes === 55 ? "out of memory" : noMemory;
    expect(result).toEqual({
      type: "completed",
      value: [megabytes * 1_000_000, got],
      logs: ["before"],
    });
  }
});

test("a text that a program hands out is whole, or the program hears that memory is full", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 100_000 };
  const text = "界".repeat(10_000);
  const full = expect.stringMatching(/out of memory|refused more memory/u);
  const seen = {
    logged: new Set<string>(),
    returned: new Set<string>(),
    called: new Set<string>(),
  };
  for (let held = 58_000_000; held <= 61_700_000; held += 100_000) {
    const sent = new Array<unknown>();
    const start = `const text = "界".repeat(10000); console.log("before");
      globalThis.held = new Uint8Array(${held});`;
    const [logged, returned, called] = await Promise.all([
      run(`${start} console.log(text); return 42;`, undefined, { limits }),
      run(`${start} return text;`, undefined, { limits }),
      run(
        `${start} await tools.math.add({ text }); return 42;`,
        async (call) => {
          sent.push(call);
          return { type: "result", json: "null" };
        },
        { limits },
      ),
    ]);
    const failed = { type: "failed", error: full, logs: ["before"] };
    const logs = [
      ["before", text],
      ["before", NOT_LOGGED],
    ];
    expect([
      ...logs.map((lines) => ({ type: "completed", value: 42, logs: lines })),
      failed,
    ]).toContainEqual(logged);
    expect([{ type: "completed", value: text, logs: ["before"] }, failed]).toContainEqual(returned);
    expect([{ type: "completed", value: 42, logs: ["before"] }, failed]).toContainEqual(called);
    const call = { server: "math", name: "add", arguments: { text } };
    expect(called.type === "completed" ? [[call]] : [[call], []]).toContainEqual(sent);
    seen.logged.add(logged.logs.includes(text) ? "completed" : "failed");
    seen.returned.add(returned.type);
    seen.called.add(called.type);
  }
  // Otherwise the sizes above miss the point where memory ends.
  for (const types of Object.values(seen)) {
    expect([...types].toSorted()).toEqual(["completed", "failed"]);
  }
});

test("a program that fills the last bytes ends with an error about memory and keeps its logs", async () => {
  const limits = { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 100_000 };
  const text = "界".repeat(10_000);
  const full = expect.stringMatching(/out of memory|refused more memory/u);
  const failed = { type: "failed", error: full, logs: ["before"] };
  const seen = new Set<string>();
  for (let held = 58_000_000; held <= 61_700_000; held += 100_000) {
    const start = `const text = "界".repeat(10000); console.log("before");
      globalThis.held = new Uint8Array(${held});`;
    const [small, logged, thrown] = await Promise.all([
      run(
        `${start} const all = []; for (let i = 0; i < 100000; i += 1) all.push({ i });`,
        undefined,
        { limits },
      ),
      run(`${start} console.log({ text }); return 42;`, undefined, { limits }),
      run(`${start} throw { message: text };`, undefined, { limits }),
    ]);
    expect(small).toEqual(failed);
    const whole = { type: "completed", value: 42, logs: ["before", JSON.stringify({ text })] };
    const marked = { ...whole, logs: ["before", NOT_LOGGED] };
    expect([whole, marked, failed]).toContainEqual(logged);
    expect([{ ...failed, error: `Error: ${text}` }, failed]).toContainEqual(thrown);
    seen.add(logged.logs.at(-1) === JSON.stringify({ text }) ? "whole" : "not whole");
  }
  expect([...seen].toSorted()).toEqual(["not whole", "whole"]);
});

test("tool answers that do not fit together end the program with an error", async () => {
  const json = JSON.stringify("x".repeat(1_900_000));
  const result = await run(
    `const all = await Promise.all(Array.from({ length: 50 }, () => tools.math.add({})));
     return all.length;`,
    async () => ({ type: "result", json }),
    { limits: { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 } },
  );
  expect(result).toMatchObject({
    type: "failed",
    error:
      "InternalError: out of memory. A program and the tool answers that it holds may use 64 MB. Keep only the parts of each answer that you need.",
  });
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

test("a sandbox that breaks is not used again", async () => {
  const nested = "let all = []; for (let i = 0; i < 200000; i += 1) all = [all]; return all;";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expect(await run(nested)).toMatchObject({ type: "failed" });
    expect(await run("return 1")).toMatchObject({ type: "completed", value: 1 });
  }
});

test("code in a thrown value ends too", async () => {
  const endless = "Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1)";
  for (const code of [
    `throw { toJSON() { return ${endless}; } }`,
    `return { toJSON() { throw { toJSON() { return ${endless}; } }; } }`,
  ]) {
    expect(await run(code)).toMatchObject({
      type: "failed",
      error: "The program computed for more than 0.5 seconds",
    });
  }
});

test("calls wait when a program starts too many at once", async () => {
  let open = 0;
  let most = 0;
  const full = Promise.withResolvers<void>();
  // With a lower limit, 50 calls never come together.
  setTimeout(full.resolve, 2_000).unref();
  const slow: CodeRun["callTool"] = async (call) => {
    open += 1;
    most = Math.max(most, open);
    // The pause gives a call above the limit time to arrive.
    if (open === 50) setTimeout(full.resolve, 50);
    await full.promise;
    open -= 1;
    return add(call);
  };
  const many = await run(
    `const all = await Promise.all(Array.from({ length: 300 }, (_, a) => tools.math.add({ a, b: 1 })));
     return all.at(-1).sum;`,
    slow,
  );
  expect(many).toMatchObject({ type: "completed", value: 300 });
  expect(most).toBe(50);
  let started = 0;
  const flood = await run(
    `for (let a = 0; ; a += 1) tools.math.add({ a, b: 1 });`,
    async (call) => {
      started += 1;
      return add(call);
    },
  );
  expect(flood).toMatchObject({ type: "failed" });
  expect(started).toBeLessThanOrEqual(50);
});

test("calls with large arguments wait too, and one that is too large fails", async () => {
  let open = 0;
  let most = 0;
  const two = Promise.withResolvers<void>();
  const result = await run(
    `const s = "x".repeat(900_000);
     await Promise.all(Array.from({ length: 4 }, (_, a) => tools.math.add({ a, b: 1, s })));
     return await tools.math.add({ s: s + s + s }).catch((error) => error.message);`,
    async (call) => {
      open += 1;
      most = Math.max(most, open);
      // On a slow machine, the first call would be over before the second one is there.
      if (open === 2) two.resolve();
      await two.promise;
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= 1;
      return add(call);
    },
    { limits: { timeoutMs: 5000, memoryBytes: 64 * 1024 * 1024, outputBytes: 10_000 } },
  );
  expect(result).toMatchObject({
    type: "completed",
    value: "The arguments have 2700008 characters, and the limit is 2000000",
  });
  expect(most).toBe(2);
});

test("a program that does not wait for its calls hears that some were not sent", async () => {
  const started = new Array<unknown>();
  const result = await run(
    `Array.from({ length: 120 }).forEach(async (_, a) => { await tools.math.add({ a, b: 1 }); });
     return "sent";`,
    async (call) => {
      started.push(call);
      return add(call);
    },
  );
  expect(started).toHaveLength(50);
  expect(result).toMatchObject({
    type: "failed",
    error:
      "The program ended before 70 of its tool calls were sent. The others were sent. Await every call.",
  });
});

test("calls that still wait when a program ends never run for the next one", async () => {
  const quick: CodeRun["callTool"] = async (call) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    return add(call);
  };
  const foreign = new Array<unknown>();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const stopped = await run(
      `for (let a = 0; a < 5000; a += 1) tools.math.add({ a, b: 1 }); throw new Error("Stop");`,
      quick,
      // The calls take a slow machine more than the usual half second.
      { limits: { timeoutMs: 5000, memoryBytes: 16 * 1024 * 1024, outputBytes: 10_000 } },
    );
    expect(stopped).toMatchObject({ type: "failed", error: "Error: Stop" });
    const next = await run(`return await tools.math["slow-sum"]({ a: 1, b: 1 });`, async (call) => {
      if (call.name === "add") foreign.push(call);
      return quick(call);
    });
    expect(next).toMatchObject({ type: "completed", value: { sum: 2 } });
  }
  expect(foreign).toEqual([]);
});

test("a call with a function as its argument answers and does not hold up the program", async () => {
  const sent: Array<unknown> = [];
  const result = await run(
    `try { await tools.math.add(() => 1); } catch {}
     JSON.stringify = () => "{";
     try { await tools.math.add({}); } catch {}
     await new Promise(() => {});`,
    async (call) => {
      sent.push(call.arguments);
      return { type: "error", message: "No" };
    },
  );
  expect(result).toMatchObject({ type: "failed", error: expect.stringContaining("never happens") });
  expect(sent).toEqual([null]);
});

test("arguments that grow when the server reads them are too large as well", async () => {
  const result = await run(
    `JSON.stringify = () => "[" + "1e20,".repeat(200_000) + "1]";
     return await tools.math.add({}).catch((error) => error.message);`,
  );
  expect(result).toMatchObject({
    type: "completed",
    value: "The arguments have 4400003 characters, and the limit is 2000000",
  });
});

test("the limits of the output count bytes", async () => {
  const text = (characters: number) => `"界".repeat(${characters})`;
  // Two quotes and three bytes for each character.
  expect(await run(`return ${text(3332)};`)).toMatchObject({ type: "completed" });
  expect(await run(`return ${text(3333)};`)).toMatchObject({
    type: "failed",
    error: "The result has 10001 bytes, and the limit is 10000. Return less.",
  });
  expect(await run(`console.log(${text(3333)}); console.log(${text(3334)});`)).toMatchObject({
    logs: ["界".repeat(3333), "(more output was cut)"],
  });
  expect(await run(`throw ${text(5000)};`)).toMatchObject({
    type: "failed",
    error: "界".repeat(3333),
  });
});

test("empty lines count as output", async () => {
  const result = await run(`for (let i = 0; i < 20000; i += 1) console.log("");`);
  expect(result.logs).toHaveLength(10_001);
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
    error: expect.stringMatching(/not be written as JSON.*bigint/iu),
  });
  expect(await run(`const all = {}; all.self = all; return all;`)).toMatchObject({
    type: "failed",
    error: expect.stringMatching(/not be written as JSON.*circular/iu),
  });
});

test("a syntax error is reported", async () => {
  expect(await run(`return (`)).toMatchObject({
    type: "failed",
    error: expect.stringContaining("SyntaxError"),
  });
});
