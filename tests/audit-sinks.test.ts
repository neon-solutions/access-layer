import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";

import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { canonicalJson } from "../src/core/json.ts";
import { optionsFromEnv } from "../src/env.ts";
import { type AuditEvent, createAccessLayer, otlp } from "../src/index.ts";
import { Audit } from "../src/services/audit.ts";
import { startServices } from "./oracles/services.ts";
import { BASE_URL, SECRET, startApp } from "./support/app.ts";
import { emptyDatabase } from "./support/database.ts";
import { listen } from "./support/downstream.ts";

interface LogRecord {
  readonly timeUnixNano: string;
  readonly severityText: string;
  readonly eventName: string;
  readonly attributes: ReadonlyArray<{
    readonly key: string;
    readonly value: { readonly stringValue?: string; readonly intValue?: string };
  }>;
}

const open: Array<{ readonly close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const { close } of open.splice(0).toReversed()) await close();
});

const attributesOf = (record: LogRecord): Record<string, string | undefined> =>
  Object.fromEntries(
    record.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]),
  );

/** An OTLP endpoint that takes everything, or answers what the test wants. */
const startCollector = async (
  respond: (
    records: ReadonlyArray<LogRecord>,
    request: Request,
  ) => Response | undefined | Promise<Response | undefined> = () => undefined,
) => {
  const taken: Array<LogRecord> = [];
  const requests: Array<{ readonly headers: Headers; readonly records: number }> = [];
  const server = await listen(async (request) => {
    const body = await request.json();
    const records: ReadonlyArray<LogRecord> = body.resourceLogs[0].scopeLogs[0].logRecords;
    requests.push({ headers: request.headers, records: records.length });
    const answer = await respond(records, request);
    if (answer) return answer;
    taken.push(...records);
    return Response.json({ partialSuccess: {} });
  });
  open.push(server);
  return { url: `${server.url}/v1/logs`, taken, requests, close: server.close };
};

const event = (seq: number, change: Partial<AuditEvent> = {}): AuditEvent => ({
  organizationId: "org_1",
  seq,
  at: "2026-12-30T12:00:00.123Z",
  actorType: "agent",
  actorId: "agent_1",
  actorName: "Claude",
  action: "tool.call",
  target: "github.create_issue",
  outcome: "ok",
  detail: { b: 1, a: "2" },
  hash: `hash ${seq}`,
  ...change,
});

const signal = new AbortController().signal;

describe("the audit log at an OTLP endpoint", () => {
  it("arrives in order, and the endpoint alone can check the hashes", async () => {
    const collector = await startCollector();
    const app = await startApp({
      audit: { sinks: [otlp({ url: collector.url, headers: { authorization: "Bearer t0ken" } })] },
    });
    open.push(app);
    await app.owner("POST", "/api/v1/secrets", { name: "KEY", value: "a very secret value" });
    await app.createAgent([{ capability: "secrets.read.default.KEY" }]);
    const { body } = await app.owner("GET", "/api/v1/audit?limit=100");
    expect(body.length).toBeGreaterThan(3);
    await vi.waitFor(() => expect(collector.taken).toHaveLength(body.length), 10_000);

    const sent = collector.taken.map(attributesOf);
    expect(sent.map((attributes) => attributes["audit.hash"])).toEqual(
      body.map(({ hash }: AuditEvent) => hash).toReversed(),
    );
    let previous = "";
    for (const [index, record] of collector.taken.entries()) {
      const attributes = attributesOf(record);
      const entry = {
        organizationId: attributes["audit.organization.id"],
        seq: Number(attributes["audit.seq"]),
        at: new Date(Number(BigInt(record.timeUnixNano) / 1_000_000n)).toISOString(),
        actorType: attributes["audit.actor.type"],
        actorId: attributes["audit.actor.id"] ?? null,
        actorName: attributes["audit.actor.name"],
        action: attributes["audit.action"],
        target: attributes["audit.target"],
        outcome: attributes["audit.outcome"],
        detail: JSON.parse(attributes["audit.detail"] ?? ""),
      };
      const hash = createHash("sha256")
        .update(`${previous}\n${canonicalJson(entry)}`)
        .digest("base64url");
      expect([index + 1, hash]).toEqual([entry.seq, attributes["audit.hash"]]);
      previous = hash;
    }
    expect(JSON.stringify(collector.taken)).not.toContain("a very secret value");
    for (const { headers } of collector.requests) {
      expect(headers.get("authorization")).toBe("Bearer t0ken");
    }
  });

  it("gets everything later when it was down, and no change waits for it", async () => {
    let isDown = true;
    const collector = await startCollector(() =>
      isDown ? new Response("Try again", { status: 503 }) : undefined,
    );
    const app = await startApp({ audit: { sinks: [otlp({ url: collector.url })] } });
    open.push(app);
    expect((await app.owner("POST", "/api/v1/agents", { name: "Claude" })).status).toBe(200);
    await vi.waitFor(() => expect(collector.requests.length).toBeGreaterThan(1), 10_000);
    expect(collector.taken).toEqual([]);
    isDown = false;
    const { body } = await app.owner("GET", "/api/v1/audit?limit=100");
    await vi.waitFor(() => expect(collector.taken).toHaveLength(body.length), 10_000);
  });

  it("gets the entries again after an answer that access-layer cannot read", async () => {
    const batches: Array<ReadonlyArray<AuditEvent>> = [];
    const sink = {
      name: "broken",
      write: async (events: ReadonlyArray<AuditEvent>) => {
        batches.push(events);
        if (batches.length > 1) return undefined;
        return {
          rejected: 1,
          get reason(): string {
            throw new Error("It has no reason");
          },
        };
      },
    };
    open.push(await startApp({ audit: { sinks: [sink] } }));
    await vi.waitFor(() => expect(batches.length).toBeGreaterThan(1), 10_000);
    expect(batches[1]).toEqual(batches[0]);
  });

  it("gets what another server wrote before it stopped, with the next maintenance", async () => {
    const { storage } = await emptyDatabase();
    const before = await startApp({ storage });
    await before.owner("POST", "/api/v1/agents", { name: "Claude" });
    const { body } = await before.owner("GET", "/api/v1/audit?limit=100");
    await before.close();

    const collector = await startCollector();
    const app = createAccessLayer({
      baseUrl: BASE_URL,
      storage,
      secret: SECRET,
      audit: { sinks: [otlp({ url: collector.url })] },
    });
    open.push(app);
    const answer = await app.fetch(
      new Request(`${BASE_URL}/internal/maintain`, { method: "POST" }),
    );
    expect(await answer.json()).toEqual({ ran: true });
    expect(collector.taken).toHaveLength(body.length);
  });

  it("is one of several sinks, and each one needs its own name", async () => {
    const [first, second] = [await startCollector(), await startCollector()];
    const sinks = [otlp({ url: first.url }), otlp({ url: second.url, name: "second" })];
    const app = await startApp({ audit: { sinks } });
    open.push(app);
    for (const { taken } of [first, second]) {
      await vi.waitFor(() => expect(taken.length).toBeGreaterThan(0), 10_000);
    }
    const { storage } = await emptyDatabase();
    // As JavaScript allows them.
    const nameless = JSON.parse(JSON.stringify({ ...otlp({ url: first.url }), name: undefined }));
    for (const unnamed of [
      [otlp({ url: first.url }), otlp({ url: second.url })],
      [otlp({ url: first.url, name: "" })],
      [nameless],
      [otlp({ url: first.url, name: "1" }), JSON.parse('{ "name": 1 }')],
      // Postgres stores both as the same text.
      [otlp({ url: first.url, name: "a\uD800" }), otlp({ url: first.url, name: "a\uFFFD" })],
    ]) {
      expect(() =>
        createAccessLayer({
          baseUrl: BASE_URL,
          storage,
          secret: SECRET,
          audit: { sinks: unnamed },
        }),
      ).toThrow("name of its own");
    }
  });
});

const addEntry = (organizationId: string) =>
  Effect.flatMap(Audit, (audit) =>
    audit.record({
      organizationId,
      actor: { type: "system", id: null, name: "Test" },
      action: "test",
      target: "",
    }),
  );

describe("a sink that was down", () => {
  it("gets more entries at once again", async () => {
    const services = await startServices({ withSinks: true });
    open.push(services);
    const { AuditDelivery, run, sinks } = services;
    const sizes: Array<number> = [];
    let isDown = true;
    sinks.first = async (events) => {
      if (isDown) throw new DOMException("No answer", "TimeoutError");
      // The services come with an organization that has an entry too.
      if (events[0]?.organizationId === "org_1") sizes.push(events.length);
    };
    const organizations = Array.from({ length: 300 }, () => "org_1");
    await run(Effect.forEach(organizations, addEntry));
    const deliver = Effect.flatMap(AuditDelivery, (delivery) => delivery.deliver);
    for (let attempts = 0; attempts < 9; attempts += 1) await run(deliver);
    isDown = false;
    await run(deliver);
    expect(sizes).toEqual([
      ...[1, 2, 4, 7, 13].flatMap((size) => Array.from({ length: 10 }, () => size)),
      25,
      5,
    ]);
  });
});

describe("a host that ends each request", () => {
  it("comes to an organization that waits, however many others come", async () => {
    const services = await startServices({ withSinks: true });
    open.push(services);
    const { AuditDelivery, run, sinks } = services;
    const known = new Set<string>();
    const delivered: Array<string> = [];
    let hanging = 0;
    sinks.first = async ([entry], { signal: stop }) => {
      const id = entry?.organizationId ?? "";
      if (known.has(id)) return void delivered.push(id);
      known.add(id);
      hanging += 1;
      await new Promise((resolve) => stop.addEventListener("abort", resolve));
      hanging -= 1;
    };
    await run(addEntry("waits"));
    for (let requests = 0; requests < 4; requests += 1) {
      const others = [1, 2, 3, 4].map((index) => `other ${requests} ${index}`);
      await run(Effect.forEach(others, addEntry));
      await run(
        Effect.gen(function* () {
          const { deliver } = yield* AuditDelivery;
          const request = yield* Effect.forkChild(deliver.pipe(Effect.timeoutOption("45 seconds")));
          while (request.pollUnsafe() === undefined) {
            yield* TestClock.withLive(Effect.sleep("5 millis"));
            // As many as it sends at once.
            if (hanging === 4) yield* TestClock.adjust("45 seconds");
          }
        }),
      );
    }
    expect(delivered).toContain("waits");
  });
});

describe("otlp()", () => {
  it("sends an entry as a log record", async () => {
    const collector = await startCollector();
    const answer = await otlp({ url: collector.url }).write([event(7)], { signal });
    expect(answer).toBeUndefined();
    expect(collector.taken).toEqual([
      {
        timeUnixNano: "1798632000123000000",
        observedTimeUnixNano: "1798632000123000000",
        severityNumber: 9,
        severityText: "INFO",
        eventName: "tool.call",
        body: { stringValue: "Claude tool.call github.create_issue (ok)" },
        attributes: [
          { key: "audit.organization.id", value: { stringValue: "org_1" } },
          { key: "audit.seq", value: { intValue: "7" } },
          { key: "audit.action", value: { stringValue: "tool.call" } },
          { key: "audit.actor.type", value: { stringValue: "agent" } },
          { key: "audit.actor.id", value: { stringValue: "agent_1" } },
          { key: "audit.actor.name", value: { stringValue: "Claude" } },
          { key: "audit.target", value: { stringValue: "github.create_issue" } },
          { key: "audit.outcome", value: { stringValue: "ok" } },
          { key: "audit.detail", value: { stringValue: '{"a":"2","b":1}' } },
          { key: "audit.hash", value: { stringValue: "hash 7" } },
        ],
      },
    ]);
  });

  it("shows what was denied or failed with its severity", async () => {
    const collector = await startCollector();
    const outcomes = ["ok", "pending", "denied", "error"] as const;
    const events = outcomes.map((outcome, index) => event(index + 1, { outcome }));
    await otlp({ url: collector.url }).write(events, { signal });
    expect(collector.taken.map(({ severityText }) => severityText)).toEqual([
      "INFO",
      "INFO",
      "WARN",
      "ERROR",
    ]);
  });

  it("sends the others when the endpoint refuses one entry", async () => {
    for (const status of [400, 413]) {
      const collector = await startCollector((records) =>
        records.some((record) => attributesOf(record)["audit.seq"] === "12")
          ? new Response("It is too old", { status })
          : undefined,
      );
      const events = Array.from({ length: 25 }, (_, index) => event(index + 1));
      expect(await otlp({ url: collector.url }).write(events, { signal })).toEqual({
        rejected: 1,
        reason: `The OTLP endpoint answered ${status}: It is too old`,
      });
      const numbers = collector.taken.map((record) => Number(attributesOf(record)["audit.seq"]));
      expect(numbers).toEqual(events.map(({ seq }) => seq).filter((seq) => seq !== 12));
    }
  });

  it("asks for fewer entries when a rate limit refuses several of them", async () => {
    const { url } = await startCollector(() => new Response("Slow down", { status: 429 }));
    const sink = otlp({ url });
    const message = "The OTLP endpoint answered 429: Slow down";
    const several = sink.write([event(1), event(2)], { signal });
    await expect(several).rejects.toMatchObject({ name: "TimeoutError", message });
    const one = sink.write([event(1)], { signal });
    await expect(one).rejects.toMatchObject({ name: "Error", message });
  });

  it("asks for fewer entries when the endpoint took only the first of them", async () => {
    const { url, taken } = await startCollector((records) => {
      if (records.length > 1) return new Response("Too large", { status: 413 });
      return taken.length > 0 ? new Response("Slow down", { status: 429 }) : undefined;
    });
    const writing = otlp({ url }).write([event(1), event(2)], { signal });
    await expect(writing).rejects.toMatchObject({
      name: "TimeoutError",
      message: expect.stringContaining("The OTLP endpoint answered 429: Slow down"),
    });
  });

  it("reports the entries that the endpoint took and dropped", async () => {
    const answers = [
      [{ partialSuccess: { rejectedLogRecords: "2", errorMessage: "too old" } }, 2, "too old"],
      [{ partialSuccess: { rejectedLogRecords: 1 } }, 1, "The endpoint gave no reason"],
    ] as const;
    for (const [body, rejected, reason] of answers) {
      const { url } = await startCollector(() => Response.json(body));
      expect(await otlp({ url }).write([event(1), event(2)], { signal })).toEqual({
        rejected,
        reason,
      });
    }
    // Loki answers without a body.
    const { url } = await startCollector(() => new Response(null, { status: 204 }));
    expect(await otlp({ url }).write([event(1)], { signal })).toBeUndefined();
  });

  it("keeps the order when all entries together are too large", async () => {
    const collector = await startCollector(async (records) => {
      // As nginx answers.
      const headers = { "content-type": "text/html" };
      if (records.length > 1) return new Response("Too large", { status: 413, headers });
      // The first entries take the longest.
      await setTimeout(20 / Number(records.map((record) => attributesOf(record)["audit.seq"])[0]));
      return undefined;
    });
    const events = [1, 2, 3, 4, 5].map((seq) => event(seq));
    expect(await otlp({ url: collector.url }).write(events, { signal })).toBeUndefined();
    expect(collector.taken.map((record) => attributesOf(record)["audit.seq"])).toEqual(
      events.map(({ seq }) => String(seq)),
    );
  });

  it("fails, so that the entries come again, when the endpoint does not take them", async () => {
    const elsewhere = await startCollector();
    const failures = [
      [() => new Response("Who are you?", { status: 401 }), "answered 401: Who are you?"],
      [() => new Response("Slow down", { status: 429 }), "answered 429"],
      [() => new Response("Ingestion blocked", { status: 260 }), "answered 260: Ingestion blocked"],
      [
        () => new Response("<h1>Sign in</h1>", { headers: { "content-type": "Text/HTML" } }),
        "answered 200: <h1>Sign in",
      ],
      [
        () => new Response("<h1>Wrong", { status: 400, headers: { "content-type": "text/html" } }),
        "answered 400: <h1>Wrong",
      ],
      [
        () => new Response(null, { status: 307, headers: { location: elsewhere.url } }),
        "fetch failed",
      ],
    ] as const;
    for (const [respond, message] of failures) {
      const { url } = await startCollector(respond);
      await expect(otlp({ url }).write([event(1)], { signal })).rejects.toThrow(message);
    }
    // A redirect would take the credentials along.
    expect(elsewhere.requests).toEqual([]);
    const stopped = await startCollector();
    await stopped.close();
    await expect(otlp({ url: stopped.url }).write([event(1)], { signal })).rejects.toThrow(
      "fetch failed",
    );
  });

  it("removes its credentials from an answer that repeats them", async () => {
    const { url } = await startCollector((_, request) => {
      const text = `Invalid: ${request.headers.get("authorization")}`;
      return new Response(`${text}, ${text.split(" ").at(-1)}`, { status: 401 });
    });
    for (const token of ["s3cret-token", "k3y"]) {
      const headers = { "x-part": token.slice(0, 2), authorization: `Bearer ${token}` };
      const sink = otlp({ url, headers });
      headers.authorization = "Bearer changed";
      const failure = await Promise.resolve(sink.write([event(1)], { signal })).catch(String);
      expect(failure).toContain("Invalid: *** ***, ***");
      expect(failure).not.toContain(token);
    }
  });

  it("removes its credentials from an answer that escapes them as JSON", async () => {
    const { url } = await startCollector((_, request) => {
      const message = `Invalid: token=${request.headers.get("authorization")?.split(" ").at(-1)}`;
      const json = JSON.stringify({ message }).replaceAll("/", "\\/").replaceAll("+", "\\u002B");
      return new Response(`${message} ${json}`, { status: 401 });
    });
    for (const token of [String.raw`a/b+c"d\e\\f==`, "\\".repeat(200), "ab12".repeat(2000)]) {
      // Without care, `2` breaks up the escape `\u002B`, and `=a` takes the start of the token.
      const headers = { "x-tenant": "2", "x-part": "=a", authorization: `Basic ${token}` };
      const failure = await Promise.resolve(
        otlp({ url, headers }).write([event(1)], { signal }),
      ).catch(String);
      expect(failure).toBe(
        'Error: The OTLP endpoint answered 401: Invalid: token=*** {"message":"Invalid: token=***"}',
      );
    }
  });

  it("removes its credentials from JSON inside of JSON", async () => {
    const { url } = await startCollector((_, request) => {
      const message = `Invalid: ${request.headers.get("authorization")}`;
      const json = JSON.stringify({ message }).replaceAll("/", "\\/").replaceAll("+", "\\u002B");
      return Response.json({ upstream: json }, { status: 502 });
    });
    const headers = { authorization: String.raw`Basic a/b+c"d\e==` };
    await expect(otlp({ url, headers }).write([event(1)], { signal })).rejects.toThrow(
      'answered 502: {"upstream":"{"message":"Invalid: *** ***"}"}',
    );
  });

  it("refuses options that cannot work, without repeating a credential", () => {
    expect(() => otlp({ url: "collector:4318" })).toThrow("http(s) address");
    expect(() => otlp({ url: "https://me:s3cret@example.com/v1/logs" })).toThrow(/^(?!.*s3cret)/u);
    expect(() =>
      otlp({ url: "https://example.com/v1/logs", headers: { authorization: "s3cret\nvalue" } }),
    ).toThrow(/^otlp\(\) cannot send the header "authorization"$/u);
  });
});

describe("the environment", () => {
  const read = (env: Record<string, string>) =>
    optionsFromEnv({ ACCESS_LAYER_SECRET: SECRET, ...env }).audit?.sinks ?? [];

  it("names an endpoint and its headers", async () => {
    const collector = await startCollector();
    const [sink, ...others] = read({
      ACCESS_LAYER_AUDIT_OTLP_URL: collector.url,
      ACCESS_LAYER_AUDIT_OTLP_HEADERS: "authorization=Bearer%20a=b%2Cc, x-tenant=acme",
    });
    expect(others).toEqual([]);
    await sink?.write([event(1)], { signal });
    const headers = collector.requests[0]?.headers;
    expect(headers?.get("authorization")).toBe("Bearer a=b,c");
    expect(headers?.get("x-tenant")).toBe("acme");
    expect(read({})).toEqual([]);
  });

  it("says which variable has a wrong address, without repeating its password", () => {
    for (const url of ["collector:4318", "https://me:s3cret@example.com/v1/logs"]) {
      expect(() => read({ ACCESS_LAYER_AUDIT_OTLP_URL: url })).toThrow(
        /^ACCESS_LAYER_AUDIT_OTLP_URL has to be an http\(s\) address (?!.*s3cret)/u,
      );
    }
  });

  it("does not repeat headers that it cannot read", () => {
    for (const headers of ["s3cret", "authorization=s3cret%"]) {
      expect(() =>
        read({
          ACCESS_LAYER_AUDIT_OTLP_URL: "https://example.com/v1/logs",
          ACCESS_LAYER_AUDIT_OTLP_HEADERS: headers,
        }),
      ).toThrow(/^ACCESS_LAYER_AUDIT_OTLP_HEADERS has to look like (?!.*s3cret)/u);
    }
  });
});
