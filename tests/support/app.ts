import { createAccessLayer, type AccessLayerOptions } from "../../src/index.ts";
import { emptyDatabase } from "./database.ts";

export const BASE_URL = "http://localhost:4100";
export const SECRET = "test-secret-with-more-than-32-characters";

const storeCookies = (jar: Map<string, string>, response: Response) => {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair = ""] = cookie.split(";");
    const at = pair.indexOf("=");
    const value = pair.slice(at + 1);
    if (value === "" || /max-age=0/iu.test(cookie)) jar.delete(pair.slice(0, at));
    else jar.set(pair.slice(0, at), value);
  }
};

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  // Tests read fields of many different answers.
  // oxlint-disable-next-line typescript/no-explicit-any
  readonly body: any;
}

let browsers = 0;

/** A browser with its own cookies and address. Sign-in attempts are limited by address. */
export const browser = (fetch: (request: Request) => Promise<Response>, baseUrl = BASE_URL) => {
  const jar = new Map<string, string>();
  browsers += 1;
  const address = `203.0.113.${browsers}`;
  return async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Answer> => {
    const response = await fetch(
      new Request(new URL(path, baseUrl), {
        method,
        headers: {
          origin: baseUrl,
          "x-forwarded-for": address,
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    storeCookies(jar, response);
    const text = await response.text();
    const isJson = response.headers.get("content-type")?.includes("json");
    return {
      status: response.status,
      headers: response.headers,
      body: isJson && text ? JSON.parse(text) : text,
    };
  };
};

export type Browser = ReturnType<typeof browser>;

/** An agent with a bearer token. */
export const agentClient =
  (fetch: (request: Request) => Promise<Response>, token: string, baseUrl = BASE_URL) =>
  async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const response = await fetch(
      new Request(new URL(`/api/v1/agent${path}`, baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text ? JSON.parse(text) : null,
    };
  };

export const OWNER = {
  name: "Ada",
  email: "ada@example.com",
  password: "a long password",
  organization: "Acme",
};

/** A migrated server on an empty database, with its first owner signed in. */
export const startApp = async (options: Partial<AccessLayerOptions> = {}) => {
  const app = createAccessLayer({
    baseUrl: BASE_URL,
    storage: options.storage ?? (await emptyDatabase()).storage,
    secret: SECRET,
    allowPrivateNetwork: true,
    ...options,
  });
  await app.migrate();
  const owner = browser(app.fetch, options.baseUrl);
  const setup = await owner("POST", "/api/v1/setup", OWNER);
  if (setup.status !== 204) {
    throw new Error(`Setup failed: ${setup.status} ${JSON.stringify(setup.body)}`);
  }
  /** An agent with a token and these grants. */
  const createAgent = async (
    grants: ReadonlyArray<Record<string, unknown> & { capability: string }>,
    name = "Claude",
  ) => {
    const agent = await owner("POST", "/api/v1/agents", { name });
    for (const grant of grants) {
      const added = await owner("POST", `/api/v1/agents/${agent.body.id}/grants`, grant);
      if (added.status !== 200) throw new Error(`Grant failed: ${JSON.stringify(added.body)}`);
    }
    const token = await owner("POST", `/api/v1/agents/${agent.body.id}/tokens`, { name: "test" });
    return {
      id: String(agent.body.id),
      token: String(token.body.token),
      call: agentClient(app.fetch, String(token.body.token)),
    };
  };
  return { ...app, app, owner, createAgent };
};

export type TestApp = Awaited<ReturnType<typeof startApp>>;
