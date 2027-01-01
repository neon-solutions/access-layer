import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const session = `access-mobile-${process.pid}`;
const browser = (...args: string[]) =>
  execFileSync("agent-browser", ["--session", session, ...args], {
    env: { HOME: process.env.HOME, PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 30_000,
  }).trim();

const owner = "LongName".repeat(10);
const email = `${"invite".repeat(10)}@example.com`;
const field = 'input[name="email"]';
const dialog = '[role="dialog"]';

// Wait for the opening animation so its scale cannot hide an overflow.
const measure = async (scope: string) => {
  const box = document.querySelector(scope);
  if (!box) throw new Error(`Missing ${scope}`);
  await Promise.all(box.getAnimations().map((animation) => animation.finished));
  const failures: string[] = [];
  for (const el of [box, ...box.querySelectorAll("li span, h2, pre, button")]) {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    if (el.scrollWidth > el.clientWidth || left < 0 || right > innerWidth) {
      failures.push(
        `${el.tagName} spans ${left}..${right}, content ${el.scrollWidth}/${el.clientWidth}px`,
      );
    }
    if (scope !== "main" && (top < 0 || bottom > innerHeight)) {
      failures.push(`${el.tagName} outside viewport vertically`);
    }
  }
  return failures;
};

const check = (url: string) => {
  const fit = (scope: string) => {
    const result = browser("eval", `(${measure.toString()})(${JSON.stringify(scope)})`);
    assert.equal(result, "[]", `${scope}: ${result}`);
  };
  browser("set", "viewport", "320", "640");
  browser("open", `${url}/setup`);
  browser("fill", 'input[name="organization"]', "Mobile");
  browser("fill", 'input[name="name"]', owner);
  browser("fill", field, "owner@example.com");
  browser("fill", 'input[name="password"]', "a local test password");
  browser("click", 'button:text-is("Create the organization")');
  browser("wait", "--url", `${url}/`);
  browser("open", `${url}/team`);
  browser("wait", `main:has-text("${owner}")`);
  fit("main");
  browser("click", 'button:text-is("Invite")');
  browser("fill", field, email);
  browser("click", 'button:text-is("Create the link")');
  browser("wait", `${dialog} pre`);
  fit(dialog);
  const link = browser("get", "text", `${dialog} pre`);
  assert(link.startsWith(`${url}/invite/`), "Missing invitation URL");
  browser("click", `${dialog} pre + button`);
  const copied = `document.querySelector('[role="dialog"] [aria-label="Copied"]')`;
  browser("wait", "--fn", `${copied} || document.body.innerText.includes("Could not copy")`);
  const success = browser("eval", `Boolean(${copied})`) === "true";
  if (!success) {
    // Chromium can deny a write even when the permission query says "granted".
    const probe = `navigator.clipboard.writeText("clipboard check").then(() => true, () => false)`;
    assert.equal(browser("eval", probe), "false", "Only the copy button failed to write");
    console.log("Chromium denied clipboard writes. Checked the error message.");
  } else if (
    browser(
      "eval",
      `navigator.permissions.query({name: "clipboard-read"}).then(p => p.state === "granted")`,
    ) === "true"
  ) {
    const matches = `navigator.clipboard.readText().then(text => text === document.querySelector('[role="dialog"] pre').textContent)`;
    assert.equal(browser("eval", matches), "true", "Clipboard differs from the displayed URL");
  } else {
    console.log("Checked copy feedback. Clipboard contents unavailable.");
  }
  browser("click", `${dialog} [data-slot="dialog-close"]`);
  browser("wait", `main li:has-text("${email}")`);
  fit("main");
  browser("click", 'main button:text-is("Revoke")');
  browser("wait", `[role="alertdialog"] h2:has-text("${email}")`);
  fit('[role="alertdialog"]');
};

const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const address = listener.address();
assert(address && typeof address === "object");
listener.close();
await once(listener, "close");

const home = await mkdtemp(join(tmpdir(), "access-mobile-"));
const server = spawn(process.execPath, ["dist/cli/main.js", "serve"], {
  env: { HOME: home, PORT: String(address.port), PATH: process.env.PATH },
  stdio: ["ignore", "pipe", "inherit"],
});
const stopped = once(server, "close");
try {
  const url = `http://localhost:${address.port}`;
  const lines = createInterface({ input: server.stdout });
  let ready = false;
  for await (const line of lines) {
    ready = line.includes(`is ready: ${url}`);
    if (ready) break;
  }
  assert(ready, "Server failed to start");
  try {
    check(url);
    console.log("Team and invitation dialogs fit at 320px");
  } finally {
    browser("close");
  }
} finally {
  server.kill();
  await stopped;
  await rm(home, { recursive: true, force: true });
}
