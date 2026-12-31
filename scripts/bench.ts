import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";

import { Effect, Layer, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";

import { listedApprovals, type GrantRule } from "../src/core/capability.ts";
import { agentClient, startApp } from "../tests/support/app.ts";
import { emptyDatabase } from "../tests/support/database.ts";
import { listen, startTracker, TRACKER_KEY } from "../tests/support/downstream.ts";
import { mcpClient } from "../tests/support/mcp.ts";

const setting = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  assert(Number.isSafeInteger(value) && value > 0, `${name} must be a positive integer`);
  return value;
};

const samples = setting("BENCH_SAMPLES", 200);
const concurrency = setting("BENCH_CONCURRENCY", 4);
const grants = setting("BENCH_GRANTS", 1000);
const warmup = setting("BENCH_WARMUP", 20);
const database = process.env["TEST_DATABASE_URL"] ? "postgres" : "pglite";
console.log(
  JSON.stringify({ node: process.version, database, samples, concurrency, warmup, grants }),
);

const measure = async (name: string, workers: number, run: (index: number) => Promise<void>) => {
  const times: Array<number> = [];
  const drive = async (count: number) => {
    let next = 0;
    const failures: Array<unknown> = [];
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (next < count) {
          const index = next++;
          const start = performance.now();
          try {
            await run(index);
            times.push(performance.now() - start);
          } catch (cause) {
            failures.push(cause);
          }
        }
      }),
    );
    if (failures.length > 0) {
      console.error(JSON.stringify({ name, workers, attempted: count, failures: failures.length }));
      throw failures[0];
    }
  };
  await drive(warmup);
  times.length = 0;
  const lag = monitorEventLoopDelay({ resolution: 5 });
  lag.enable();
  const cpu = process.cpuUsage();
  const start = performance.now();
  await drive(samples);
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  lag.disable();
  assert.equal(times.length, samples);
  times.sort((a, b) => a - b);
  const percentile = (p: number) => Number(times[Math.ceil(p * samples) - 1]?.toFixed(3));
  console.log(
    JSON.stringify({
      name,
      workers,
      completed: times.length,
      failures: 0,
      perSecond: Math.round((samples * 1000) / elapsed),
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      cpuUsPerOp: Math.round((user + system) / samples),
      maxLoopDelayMs: lag.count === 0 ? null : lag.max / 1e6,
      rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20),
    }),
  );
};

const catalog = Array.from({ length: grants }, (_, i): GrantRule => ({
  id: String(i),
  capability: `tools.catalog.item_${i}`,
  approval: i % 2 ? "auto" : "required",
  constraints: null,
  createdAt: new Date(i),
}));

// Rebuild per request, as the gateway must see revocations immediately.
await measure("approval listing (one catalog)", 1, async () => {
  const approvalFor = listedApprovals(catalog);
  for (const grant of catalog) assert.equal(approvalFor(grant.capability), grant.approval);
});

const wildcard: GrantRule = {
  id: "all",
  capability: "tools.catalog.*",
  approval: "auto",
  constraints: null,
  createdAt: new Date(0),
};
for (const rules of [[wildcard], []]) {
  const label = rules.length ? "one wildcard" : "no grants";
  const expected = rules.length ? "auto" : null;
  await measure(`approval listing (${label})`, 1, async () => {
    const approvalFor = listedApprovals(rules);
    for (const grant of catalog) assert.equal(approvalFor(grant.capability), expected);
  });
}

const items = catalog.map((_, i) => Tool.make(`item_${i}`, { success: Schema.Number }));
const toolkit = Toolkit.make(...items);
const handlers = toolkit.toLayer(
  Object.fromEntries(items.map(({ name }, i) => [name, () => Effect.succeed(i)])),
);
const web = HttpRouter.toWebHandler(
  McpServer.layerHttp({
    name: "catalog",
    version: "1.0.0",
    path: "/mcp",
    protocols: [McpProtocol.v2026_07_28],
    registrations: McpServer.toolkit(toolkit).pipe(Layer.provide(handlers)),
  }).pipe(Layer.provide(HttpServer.layerServices)),
  { disableLogger: true },
);
const { storage, query } = await emptyDatabase();
const app = await startApp({ storage });
const countAudited = async () => {
  const [row] = await query(`select count(*)::int as count from al_audit
    where action = 'tool.call' and outcome = 'ok'`);
  return Number(row.count);
};
const tracker = await startTracker();
const gateway = await listen(app.fetch);
const catalogServer = await listen(web.handler);
try {
  const stored = await app.owner("POST", "/api/v1/secrets", {
    name: "TRACKER_KEY",
    value: TRACKER_KEY,
  });
  assert.equal(stored.status, 200);
  const server = await app.owner("POST", "/api/v1/servers", {
    slug: "tracker",
    name: "Tracker",
    url: tracker.url,
    auth: "headers",
    headers: { "x-api-key": "${secrets.TRACKER_KEY}" },
  });
  assert.equal(server.body.status, "connected");
  const clients: Array<{
    mcp: ReturnType<typeof mcpClient>;
    rest: ReturnType<typeof agentClient>;
  }> = [];
  for (let i = 0; i < 2; i++) {
    const { token } = await app.createAgent([{ capability: "tools.tracker.*" }], `client-${i}`);
    const mcp = mcpClient(
      { fetch: (request) => fetch(new Request(gateway.url + "/mcp", request)) },
      token,
    );
    assert.equal((await mcp.initialize()).body.result.protocolVersion, "2025-06-18");
    clients.push({ mcp, rest: agentClient(fetch, token, gateway.url) });
  }
  const client = (i: number) => {
    const selected = clients[i % clients.length];
    assert(selected);
    return selected;
  };
  let sent = 0;
  for (const workers of new Set([1, concurrency])) {
    await measure("MCP search", workers, async (i) => {
      const reply = await client(i).mcp.tool("search", { query: "issue" });
      assert(!reply.isError && reply.text.includes("tools.tracker.create_issue("));
    });
    await measure("REST access", workers, async (i) => {
      const reply = await client(i).rest("GET", "/access");
      assert.equal(reply.status, 200);
      assert.equal(reply.body.tools.length, 5);
    });
    for (const via of ["REST", "MCP execute"]) {
      await measure(via + " tool call", workers, async (i) => {
        const args = { title: String(sent++), repo: "bench" };
        if (via === "REST") {
          const reply = await client(i).rest("POST", "/tools/tracker/create_issue", {
            arguments: args,
          });
          assert.equal(reply.status, 200);
          assert.equal(tracker.state.issues[reply.body.result.number - 1], args.title);
        } else {
          const reply = await client(i).mcp.tool("execute", {
            code: `return await tools.tracker.create_issue(${JSON.stringify(args)});`,
          });
          assert(!reply.isError);
          assert.equal(tracker.state.issues[JSON.parse(reply.text).number - 1], args.title);
        }
      });
      assert.equal(tracker.state.issues.length, sent);
      assert.equal(await countAudited(), sent);
    }
  }
  const created = await app.owner("POST", "/api/v1/servers", {
    slug: "catalog",
    name: "Catalog",
    url: catalogServer.url + "/mcp",
    auth: "none",
  });
  assert.equal(created.body.tools.length, grants);
  const large = await app.createAgent(
    [{ capability: "tools.tracker.*" }, ...catalog.map(({ capability }) => ({ capability }))],
    "large",
  );
  const call = agentClient(fetch, large.token, gateway.url);
  const search = mcpClient(
    { fetch: (request) => fetch(new Request(gateway.url + "/mcp", request)) },
    large.token,
  );
  assert.equal((await search.initialize()).body.result.protocolVersion, "2025-06-18");
  const expected = "catalog (Catalog): " + items.map(({ name }) => name).join(", ");
  await measure("MCP search (large catalog)", concurrency, async () => {
    const reply = await search.tool("search", {});
    assert(!reply.isError && reply.text.split("\n").includes(expected));
  });
  await measure("REST tool call (large grant set)", concurrency, async () => {
    const title = String(sent++);
    const reply = await call("POST", "/tools/tracker/create_issue", {
      arguments: { title, repo: "bench" },
    });
    assert.equal(reply.status, 200);
    assert.equal(tracker.state.issues[reply.body.result.number - 1], title);
  });
  assert.equal(tracker.state.issues.length, sent);
  const audited = await countAudited();
  assert.equal(audited, sent);
  assert.equal((await app.owner("GET", "/api/v1/audit/verify")).body.valid, true);
  console.log(JSON.stringify({ sent, audited, verified: true }));
} finally {
  await catalogServer.close();
  await web.dispose();
  await gateway.close();
  await app.close();
  await tracker.close();
}
