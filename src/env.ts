import { otlp } from "./adapters/otlp.ts";
import { resend } from "./adapters/resend.ts";
import type { AccessLayerOptions } from "./index.ts";

type Environment = Readonly<Record<string, string | undefined>>;

const required = (env: Environment, name: string) => {
  const value = env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

const flag = (env: Environment, name: string) => {
  const value = env[name];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} has to be true or false, and it is "${value}"`);
};

/** A pair of variables that only make sense together. */
const pair = (env: Environment, first: string, second: string) => {
  if (!env[first] && !env[second]) return undefined;
  return [required(env, first), required(env, second)] as const;
};

/** The format of `OTEL_EXPORTER_OTLP_HEADERS`: `name=value,name=value`, with encoded values. */
const headers = (env: Environment, name: string) => {
  const pairs = (env[name] ?? "").split(",").filter((header) => header.trim() !== "");
  try {
    return Object.fromEntries(
      pairs.map((header) => {
        const at = header.indexOf("=");
        if (at < 1) throw new Error("There is no name");
        return [header.slice(0, at).trim(), decodeURIComponent(header.slice(at + 1).trim())];
      }),
    );
  } catch {
    // The values are credentials, so the message must not repeat them.
    throw new Error(`${name} has to look like name=value,name=value, with encoded values`);
  }
};

const auditSinks = (env: Environment) => {
  const url = env["ACCESS_LAYER_AUDIT_OTLP_URL"];
  if (!url) return [];
  try {
    otlp({ url });
  } catch {
    // Its own message is about an option that nobody set here.
    throw new Error(
      "ACCESS_LAYER_AUDIT_OTLP_URL has to be an http(s) address without a password, such as https://collector.example.com/v1/logs",
    );
  }
  return [otlp({ url, headers: headers(env, "ACCESS_LAYER_AUDIT_OTLP_HEADERS") })];
};

/**
 * Reads the options that come from the environment on every host. Storage and the web app are
 * left to the caller.
 */
export const optionsFromEnv = (
  env: Environment,
): Omit<AccessLayerOptions, "storage" | "ui" | "baseUrl"> => {
  const signups = env["ACCESS_LAYER_SIGNUPS"] || "invited";
  if (signups !== "invited" && signups !== "open") {
    throw new Error(`ACCESS_LAYER_SIGNUPS has to be invited or open, and it is "${signups}"`);
  }
  const email = pair(env, "RESEND_API_KEY", "ACCESS_LAYER_EMAIL_FROM");
  const github = pair(env, "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET");
  const google = pair(env, "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET");
  return {
    secret: required(env, "ACCESS_LAYER_SECRET"),
    previousSecrets: (env["ACCESS_LAYER_PREVIOUS_SECRETS"] ?? "").split(",").filter(Boolean),
    signups,
    allowPrivateNetwork: flag(env, "ACCESS_LAYER_ALLOW_PRIVATE_NETWORK"),
    logArguments: !flag(env, "ACCESS_LAYER_REDACT_ARGUMENTS"),
    audit: { sinks: auditSinks(env) },
    email: email && resend({ apiKey: email[0], from: email[1] }),
    socialProviders: {
      ...(github && { github: { clientId: github[0], clientSecret: github[1] } }),
      ...(google && { google: { clientId: google[0], clientSecret: google[1] } }),
    },
  };
};
