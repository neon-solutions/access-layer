import { Predicate } from "effect";

import { canonicalJson } from "../core/json.ts";
import type { AuditEvent, AuditRejection, AuditSink } from "./contracts.ts";

export interface OtlpOptions {
  /** The complete address for logs, such as `https://collector.example.com/v1/logs`. */
  readonly url: string;
  /** Such as `{ authorization: "Bearer …" }`. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Default `otlp`. Two endpoints need two names. */
  readonly name?: string | undefined;
}

const SEVERITIES = {
  ok: { severityNumber: 9, severityText: "INFO" },
  pending: { severityNumber: 9, severityText: "INFO" },
  denied: { severityNumber: 13, severityText: "WARN" },
  error: { severityNumber: 17, severityText: "ERROR" },
} as const;

const text = (key: string, value: string) => ({ key, value: { stringValue: value } });

const toLogRecord = (event: AuditEvent) => {
  // JSON has no exact numbers of this size, so OTLP writes them as text.
  const time = `${Date.parse(event.at)}000000`;
  return {
    timeUnixNano: time,
    observedTimeUnixNano: time,
    ...SEVERITIES[event.outcome],
    eventName: event.action,
    body: {
      stringValue: `${event.actorName} ${event.action} ${event.target} (${event.outcome})`,
    },
    attributes: [
      text("audit.organization.id", event.organizationId),
      { key: "audit.seq", value: { intValue: String(event.seq) } },
      text("audit.action", event.action),
      text("audit.actor.type", event.actorType),
      ...(event.actorId === null ? [] : [text("audit.actor.id", event.actorId)]),
      text("audit.actor.name", event.actorName),
      text("audit.target", event.target),
      text("audit.outcome", event.outcome),
      text("audit.detail", canonicalJson(event.detail)),
      text("audit.hash", event.hash),
    ],
  };
};

const toRequest = (events: ReadonlyArray<AuditEvent>) => ({
  resourceLogs: [
    {
      resource: { attributes: [text("service.name", "access-layer")] },
      scopeLogs: [{ scope: { name: "access-layer/audit" }, logRecords: events.map(toLogRecord) }],
    },
  ],
});

const parse = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    // Some endpoints answer with an empty body or with plain text after they took everything.
    return undefined;
  }
};

/** JSON can write a character of a credential as `\/` or `\u002B`. */
const withoutJsonEscapes = (json: string) =>
  json.replaceAll(/\\(?:u[\da-f]{4}|["\\/])/giu, (escape) =>
    escape.length > 2
      ? String.fromCodePoint(Number.parseInt(escape.slice(2), 16))
      : escape.slice(1),
  );

/** Removes the credentials from an answer that repeats them. */
const withoutCredentials = (answer: string, headers: Readonly<Record<string, string>>) => {
  const secrets = Object.values(headers)
    // The endpoint can repeat the token without the word `Bearer`.
    .flatMap((value) => value.split(/\s+/u))
    // In plain text, a credential loses its own backslashes together with the escapes.
    .flatMap((part) => [part, withoutJsonEscapes(part)])
    .filter((part) => part.length > 0)
    // One can be a part of another.
    .toSorted((a, b) => b.length - a.length);
  const mask = (json: string) =>
    secrets.reduce((shown, secret) => shown.replaceAll(secret, "***"), withoutJsonEscapes(json));
  // Twice, because a gateway can put the JSON of another server into its own.
  return mask(mask(answer));
};

/** An endpoint can take a request and still refuse some of its entries. */
const partialRejection = (
  answer: string,
  credentials: Readonly<Record<string, string>>,
): AuditRejection | undefined => {
  const body = parse(answer);
  if (!Predicate.hasProperty(body, "partialSuccess")) return undefined;
  const { partialSuccess } = body;
  if (!Predicate.hasProperty(partialSuccess, "rejectedLogRecords")) return undefined;
  const rejected = Number(partialSuccess.rejectedLogRecords);
  if (!(rejected > 0)) return undefined;
  const reason = Predicate.hasProperty(partialSuccess, "errorMessage")
    ? withoutCredentials(String(partialSuccess.errorMessage), credentials).slice(0, 500)
    : "The endpoint gave no reason";
  return { rejected, reason };
};

const checkedUrl = (url: string) => {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (!parsed || !/^https?:$/u.test(parsed.protocol)) {
    throw new Error("The url of otlp() has to be an http(s) address");
  }
  if (parsed.username || parsed.password) {
    throw new Error("The url of otlp() must not have a password. Use headers.");
  }
  return parsed.href;
};

const checkedHeaders = (headers: Readonly<Record<string, string>>) => {
  const checked = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    try {
      checked.set(name, value);
    } catch {
      // The original error repeats the value, which is a credential.
      throw new Error(`otlp() cannot send the header ${JSON.stringify(name)}`);
    }
  }
  checked.set("content-type", "application/json");
  return checked;
};

/** Sends the audit log to an OpenTelemetry endpoint, with OTLP as JSON over HTTP. */
export const otlp = (options: OtlpOptions): AuditSink => {
  const url = checkedUrl(options.url);
  const credentials = { ...options.headers };
  const headers = checkedHeaders(credentials);

  const send = async (
    events: ReadonlyArray<AuditEvent>,
    signal: AbortSignal,
  ): Promise<AuditRejection | undefined> => {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(toRequest(events)),
      // A redirect would send the credentials to another address.
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const answer = await response.text();
    // A page for people means that the address is wrong, whatever its status says.
    const isPage = /text\/html/iu.test(response.headers.get("content-type") ?? "");
    // Loki answers 260 when it takes no entries at all.
    const isTaken = response.ok && response.status !== 260 && !isPage;
    if (isTaken) return partialRejection(answer, credentials);
    const reason = `The OTLP endpoint answered ${response.status}: ${withoutCredentials(answer, credentials).slice(0, 500)}`;
    // Another attempt with the same content gets the same answer. Proxies send a 413 as a page.
    const isRefused = response.status === 413 || (response.status === 400 && !isPage);
    // A rate limit can be lower than the size of the batch.
    if (response.status === 429 && events.length > 1)
      throw new DOMException(reason, "TimeoutError");
    if (!isRefused) throw new Error(reason);
    return events.length === 1 ? { rejected: 1, reason } : sendHalves(events, signal);
  };

  /** One entry that the endpoint refuses must not take the others with it. */
  const sendHalves = async (events: ReadonlyArray<AuditEvent>, signal: AbortSignal) => {
    const middle = Math.ceil(events.length / 2);
    // One after the other, so that the endpoint gets the entries in the order of the log.
    const first = await send(events.slice(0, middle), signal);
    const second = await send(events.slice(middle), signal).catch((failure: unknown) => {
      // The next attempt starts with the first half again, and only fewer entries get it further.
      throw new DOMException(String(failure), "TimeoutError");
    });
    if (!first || !second) return first ?? second;
    return { rejected: first.rejected + second.rejected, reason: first.reason };
  };

  return {
    name: options.name ?? "otlp",
    write: async (events, { signal }) => send(events, signal),
  };
};
