// Deploys access-layer to the linked Neon branch. It is safe to repeat.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/** The settings of the server. */
const FILE = ".env.prod";

const run = (command: string, ...args: ReadonlyArray<string>) => {
  const { error, status } = spawnSync(command, args, { stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) process.exit(1);
};

const load = (file: string) => {
  const values = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  Object.assign(process.env, values);
  return values;
};

// Writes DATABASE_URL and the address of the branch to .env.local.
run("neon", "env", "pull");
const { NEON_BRANCH_ID, NEON_FUNCTION_HOST_SUFFIX } = load(".env.local");
const stored = load(FILE);

if (!stored.ACCESS_LAYER_SECRET) {
  const secret = randomBytes(32).toString("base64url");
  appendFileSync(FILE, `ACCESS_LAYER_SECRET=${secret}\n`, { mode: 0o600 });
  process.env.ACCESS_LAYER_SECRET = secret;
  console.log(`Added ACCESS_LAYER_SECRET to ${FILE}. Back it up: the stored secrets need it.`);
}
// Set it in the file for a custom domain. Every Neon branch has an address of its own.
process.env.ACCESS_LAYER_URL ||= `https://${NEON_BRANCH_ID}-access${NEON_FUNCTION_HOST_SUFFIX}`;

// The deployed code keeps running on the new tables until `neon deploy`.
run("access-layer", "migrate");
run("neon", "deploy", "--env", FILE, ...process.argv.slice(2));
run("access-layer", "setup-link");
