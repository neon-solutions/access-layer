import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

import { type Packument, planRelease } from "./release-plan.ts";

/** Decides for the release workflow what to publish. The answer goes to the outputs of the step. */
const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

const { name, version }: { name: string; version: string } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const response = await fetch(`https://registry.npmjs.org/${name}`);
if (!response.ok && response.status !== 404) {
  throw new Error(`npm answered ${response.status} for ${name}`);
}
const packument: Packument = response.ok ? await response.json() : {};

git("fetch", "--tags", "origin", "main");
const plan = planRelease({
  packageVersion: version,
  packument,
  tags: git("tag", "--list", "v*").split("\n").filter(Boolean),
  head: git("rev-parse", "HEAD"),
  main: git("rev-parse", "origin/main"),
});

console.log(plan);
const output = process.env["GITHUB_OUTPUT"];
if (output) {
  const lines = [
    `action=${plan.action}`,
    ...(plan.action === "skip" ? [] : [`version=${plan.version}`]),
  ];
  appendFileSync(output, `${lines.join("\n")}\n`);
}
