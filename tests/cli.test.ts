import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { agentClient, browser, type Browser, OWNER } from "./support/app.ts";
import { listen } from "./support/downstream.ts";

const MAIN = join(import.meta.dirname, "../src/cli/main.ts");

let home: string;
let port: number;
let url: string;
let owner: Browser;
let stopServer: () => Promise<number | null>;
let serverOutput = "";

const environment = (extra: Record<string, string> = {}) => ({
  PATH: process.env["PATH"] ?? "",
  HOME: home,
  ...extra,
});

const start = (args: ReadonlyArray<string>, options: { env?: Record<string, string> } = {}) => {
  const child = spawn(process.execPath, [MAIN, ...args], {
    env: environment(options.env),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const waiting: Array<() => void> = [];
  const add = () => {
    for (const check of waiting) check();
  };
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    add();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    add();
  });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  /** Resolves with the first match in the output. */
  const seen = (pattern: RegExp) =>
    new Promise<RegExpExecArray>((resolve, reject) => {
      const check = () => {
        const match = pattern.exec(`${stdout}\n${stderr}`);
        if (match) resolve(match);
      };
      waiting.push(check);
      child.on("close", () => reject(new Error(`Ended without ${pattern}: ${stdout}${stderr}`)));
      check();
    });
  return { child, done, seen };
};

const cli = (
  args: ReadonlyArray<string>,
  options: { env?: Record<string, string>; input?: string } = {},
) => {
  const { child, done } = start(args, options);
  child.stdin.end(options.input ?? "");
  return done;
};

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "access-layer-cli-"));
  port = await freePort();
  url = `http://localhost:${port}`;
  const server = start(["serve"], { env: { PORT: String(port) } });
  await server.seen(/is ready: .*\n[^]*Set it up: .*\/setup/u);
  stopServer = async () => {
    server.child.kill("SIGTERM");
    const result = await server.done;
    serverOutput = result.stdout + result.stderr;
    return result.code;
  };
  owner = browser(fetch, url);
  expect((await owner("POST", "/api/v1/setup", OWNER)).status).toBe(204);
});

afterAll(async () => {
  await stopServer();
  expect(serverOutput).not.toMatch(/error/iu);
  await rm(home, { recursive: true, force: true });
});

const approveRequests = async () => {
  const { body } = await owner("GET", "/api/v1/requests");
  for (const { id } of body) {
    await owner("POST", `/api/v1/requests/${id}`, { decision: "approve" });
  }
};

describe("access-layer serve", () => {
  it("keeps its key and answers only on its own host name", async () => {
    expect((await stat(join(home, ".access-layer/secret"))).mode & 0o777).toBe(0o600);
    // `fetch` does not let anybody set the host.
    const { get } = await import("node:http");
    const answer = await new Promise<{ status?: number; text: string }>((resolve) => {
      get(
        { host: "127.0.0.1", port, path: "/healthz", headers: { host: "evil.example" } },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ status: response.statusCode, text }));
        },
      );
    });
    expect(answer.status).toBe(421);
    expect(answer.text).toContain("Set ACCESS_LAYER_URL");
  });

  it("refuses a body that would fill its memory", async () => {
    const large = { email: OWNER.email, password: "x".repeat(2_000_001) };
    const visitor = browser(fetch, `http://localhost:${port}`);
    expect((await visitor("POST", "/api/v1/setup", large)).status).toBe(413);
    expect((await visitor("POST", "/api/auth/sign-in/email", large)).status).toBe(413);
  });

  it("answers the running requests before it stops", async () => {
    const other = await freePort();
    const address = `http://localhost:${other}`;
    const env = { PORT: String(other), ACCESS_LAYER_DATA_DIR: join(home, "stopping") };
    const server = start(["serve"], { env });
    await server.seen(/Set it up/u);
    const admin = browser(fetch, address);
    await admin("POST", "/api/v1/setup", OWNER);
    const agent = await admin("POST", "/api/v1/agents", { name: "Careful" });
    const path = `/api/v1/agents/${agent.body.id}`;
    const grant = { capability: "secrets.read.default.KEY", approval: "required" };
    await admin("POST", `${path}/grants`, grant);
    const token = await admin("POST", `${path}/tokens`, { name: "t" });
    const call = agentClient(fetch, token.body.token, address);
    const asking = call("GET", "/secrets/default/KEY?waitSeconds=2");
    await new Promise((resolve) => setTimeout(resolve, 500));
    server.child.kill("SIGTERM");
    expect((await asking).body._tag).toBe("ApprovalPending");
    expect((await server.done).code).not.toBe(1);
  });

  it("sends the audit log to an endpoint as soon as it starts again", async () => {
    const paths: Array<string> = [];
    const collector = await listen(async (request) => {
      paths.push(new URL(request.url).pathname);
      return Response.json({});
    });
    onTestFinished(collector.close);
    const other = await freePort();
    const env = { PORT: String(other), ACCESS_LAYER_DATA_DIR: join(home, "audited") };
    const before = start(["serve"], { env });
    onTestFinished(() => void before.child.kill());
    await before.seen(/Set it up/u);
    await browser(fetch, `http://localhost:${other}`)("POST", "/api/v1/setup", OWNER);
    before.child.kill("SIGTERM");
    await before.done;
    const audited = { ...env, ACCESS_LAYER_AUDIT_OTLP_URL: `${collector.url}/v1/logs` };
    const after = start(["serve"], { env: audited });
    onTestFinished(async () => {
      after.child.kill();
      await after.done;
    });
    await after.seen(/is ready/u);
    await vi.waitFor(() => expect(paths).toEqual(["/v1/logs"]), 10_000);
  });
});

describe("messages", () => {
  it("say what is wrong with a command", async () => {
    const used = await cli(["serve", "--port", String(port)], {
      env: { ACCESS_LAYER_DATA_DIR: join(home, "second") },
    });
    expect(used).toMatchObject({ code: 1 });
    expect(used.stderr).toContain(`Port ${port} is in use`);
    const folder = await cli(["serve"], { env: { PORT: String(await freePort()) } });
    expect(folder.stderr).toContain("Stop it first");
    const capability = await cli(["login", url, "--request", "billing"]);
    expect(capability.stderr).toContain("secrets.read.<project>.<NAME>");
    const env = { ACCESS_LAYER_URL: `${url}/`, ACCESS_LAYER_TOKEN: "alt_wrong" };
    const name = await cli(["secrets", "get", "billing/", "--reveal"], { env });
    expect(name.stderr).toContain("Use <project>/<NAME>");
    expect((await cli(["whoami"], { env })).stderr).not.toContain("does not answer");
  });
});

describe("an agent at the command line", () => {
  it("gives another agent access", async () => {
    const [lead, helper] = await Promise.all(
      ["Lead", "Helper"].map((name) => owner("POST", "/api/v1/agents", { name })),
    );
    const agent = `/api/v1/agents/${lead?.body.id}`;
    const capability = "secrets.read.default.*";
    await owner("POST", `${agent}/grants`, { capability });
    await owner("POST", `${agent}/grants`, { capability: "agents.grant" });
    const { body } = await owner("POST", `${agent}/tokens`, { name: "cli" });
    const env = { ACCESS_LAYER_URL: url, ACCESS_LAYER_TOKEN: body.token };
    const give = (...args: ReadonlyArray<string>) =>
      cli(["grant", "Helper", ...args, "--reason", "Report", "--for", "8h"], { env });
    const given = await give(capability);
    expect(given.stdout).toMatch(/^Helper may use secrets\.read\.default\.\* until \d{4}-/u);
    const refused = await give("tools.tracker.*");
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain("Not possible: tools.tracker.*");
    const { body: other } = await owner("GET", `/api/v1/agents/${helper?.body.id}`);
    expect(other.grants).toMatchObject([{ capability, reason: "From Lead: Report" }]);
  });

  it("shows how to sign in again when the stored key cannot sign a request", async () => {
    const directory = join(home, "incomplete-key");
    await mkdir(join(directory, "access-layer"), { recursive: true });
    await writeFile(
      join(directory, "access-layer/config.json"),
      JSON.stringify({
        current: url,
        servers: { [url]: { agentId: "agent", hostId: "host", hostKey: {}, agentKey: {} } },
      }),
    );
    const result = await cli(["whoami"], { env: { XDG_CONFIG_HOME: directory } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`access-layer login ${url}`);
  });

  it("signs in, asks for access and works with secrets", async () => {
    const before = await cli(["whoami"]);
    expect(before.code).toBe(1);
    expect(before.stderr).toContain("access-layer login <url>");

    const signIn = start(["login", url, "--name", "Codex", "--request", "secrets.write.default.*"]);
    const [link] = await signIn.seen(/http\S+\/approve\S+/u);
    const page = new URL(link);
    const decided = await owner("POST", `/api/v1/claims/${page.searchParams.get("agent_id")}`, {
      code: page.searchParams.get("code"),
      decision: "approve",
    });
    expect(decided.status).toBe(204);
    expect(await signIn.done).toMatchObject({ code: 0 });
    expect((await stat(join(home, ".config/access-layer/config.json"))).mode & 0o777).toBe(0o600);
    expect((await cli(["whoami"])).stdout).toContain("Codex in Acme");
    await approveRequests();

    const saved = await cli(
      [
        "secrets",
        "set",
        "API_KEY",
        "--note",
        "From the console",
        "--tag",
        "ci",
        "--expires",
        "30d",
      ],
      { input: "sk-test-value-1\n" },
    );
    expect(saved).toMatchObject({ code: 0, stdout: "Saved default/API_KEY, version 1\n" });

    // Writing does not allow reading.
    expect(await cli(["secrets", "get", "API_KEY", "--reveal"])).toMatchObject({
      code: 1,
      stdout: "",
    });
    await cli(["request", "secrets.read.default.API_KEY", "--reason", "To test"]);
    await approveRequests();

    const listed = await cli(["secrets", "list"]);
    expect(listed.stdout).toContain("default/API_KEY [read, write]");
    expect(listed.stdout).toContain("in 30 days");
    expect(listed.stdout).toContain("From the console");
    expect(listed.stdout).not.toContain("sk-test");
    expect(JSON.parse((await cli(["secrets", "list", "--tag", "other", "--json"])).stdout)).toEqual(
      [],
    );

    const file = join(home, "key");
    expect(await cli(["secrets", "get", "API_KEY", "--output", file])).toMatchObject({
      code: 0,
      stdout: "",
    });
    expect(await readFile(file, "utf8")).toBe("sk-test-value-1");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await cli(["secrets", "get", "API_KEY", "--output", file])).stderr).toContain("exists");
    expect((await cli(["secrets", "get", "API_KEY"])).code).toBe(1);

    const changed = await cli([
      "secrets",
      "set",
      "API_KEY",
      "--details-only",
      "--expires",
      "never",
    ]);
    expect(changed.code).toBe(0);
    expect((await cli(["secrets", "list"])).stdout).not.toContain("expires");
  });

  it("runs a program with secrets and hides them in its output", async () => {
    const script = join(home, "program.mjs");
    await writeFile(
      script,
      `console.log(process.env.OTHER, process.env.OTHER.length, process.argv.slice(2).join("|"));
       console.error(Buffer.from(process.env.OTHER).toString("base64"));
       console.log("token:", process.env.ACCESS_LAYER_TOKEN);
       process.stdin.on("data", (chunk) => process.stdout.write(chunk));
       process.stdin.on("end", () => process.exit(7));`,
    );
    const ran = await cli(
      ["run", "--secret", "API_KEY=OTHER", "--", process.execPath, script, "--flag", "a b"],
      { input: "typed" },
    );
    expect(ran).toEqual({
      code: 7,
      stdout: "*** 15 --flag|a b\ntoken: undefined\ntyped",
      stderr: "***\n",
    });
    const project = await cli([
      "run",
      "--project",
      "default",
      "--no-mask",
      "--",
      "sh",
      "-c",
      'echo "$API_KEY"; kill -TERM $$',
    ]);
    expect(project).toMatchObject({ code: 143, stdout: "sk-test-value-1\n" });
    const missing = await cli(["run", "--secret", "API_KEY", "--", "no-such-program"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("no-such-program");
    const denied = await cli(["run", "--secret", "NOPE", "--", "sh", "-c", "echo ran"]);
    expect(denied).toMatchObject({ code: 1, stdout: "" });
  });

  it("waits until a person approves", async () => {
    const agent = await owner("POST", "/api/v1/agents", { name: "Careful" });
    await owner("POST", `/api/v1/agents/${agent.body.id}/grants`, {
      capability: "secrets.read.default.API_KEY",
      approval: "required",
    });
    const token = await owner("POST", `/api/v1/agents/${agent.body.id}/tokens`, { name: "t" });
    const env = { ACCESS_LAYER_URL: url, ACCESS_LAYER_TOKEN: String(token.body.token) };
    const asking = start(["secrets", "get", "API_KEY", "--reveal"], { env });
    const [, id] = await asking.seen(/Waiting for approval: \S+\/approvals\/(\S+)/u);
    await owner("POST", `/api/v1/approvals/${id}`, { decision: "approve" });
    expect(await asking.done).toMatchObject({ code: 0, stdout: "sk-test-value-1\n" });
    const impatient = await cli(["secrets", "get", "API_KEY", "--reveal", "--wait", "0"], { env });
    expect(impatient).toMatchObject({ code: 1, stdout: "" });
  });
});
