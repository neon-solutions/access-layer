/**
 * The parts of access-layer that you can replace. They are plain TypeScript, so an adapter needs
 * no knowledge of Effect.
 */

export interface SecretStoreKey {
  readonly organizationId: string;
  /** Unique within the organization. */
  readonly key: string;
}

/**
 * Holds secret values and the tokens of downstream servers. The default encrypts them into the
 * database. Implement this to keep them in AWS Secrets Manager, HashiCorp Vault or similar.
 */
export interface SecretStore {
  readonly get: (key: SecretStoreKey) => Promise<string | undefined>;
  readonly put: (entry: SecretStoreKey & { readonly value: string }) => Promise<void>;
  readonly remove: (key: SecretStoreKey) => Promise<void>;
}

export interface CodeTool {
  readonly server: string;
  readonly name: string;
}

interface Answer {
  /**
   * The program gets its answers one at a time in this order, from 0 on. A program that starts
   * again gets them in the order of its first run, so it takes the same path. Answers without a
   * position come when they are there.
   */
  readonly position?: number | undefined;
}

export type ToolOutcome =
  /** The value as JSON text, because it takes many times as much memory as an object. */
  | (Answer & { readonly type: "result"; readonly json: string })
  /** Thrown inside the program as an `Error`. */
  | (Answer & { readonly type: "error"; readonly message: string })
  /** The call waits for a person. The program stops here and runs again later. */
  | { readonly type: "suspend" };

export interface CodeRun {
  /** The body of an async JavaScript function. */
  readonly code: string;
  readonly tools: ReadonlyArray<CodeTool>;
  readonly callTool: (call: {
    readonly server: string;
    readonly name: string;
    readonly arguments: unknown;
  }) => Promise<ToolOutcome>;
  /** `Date.now()` and `Math.random()` have to repeat for the same seed. */
  readonly seed: { readonly now: number; readonly random: number };
  readonly limits: {
    readonly timeoutMs: number;
    readonly memoryBytes: number;
    readonly outputBytes: number;
  };
  readonly signal: AbortSignal;
}

export type CodeResult = {
  readonly logs: ReadonlyArray<string>;
} & (
  | { readonly type: "completed"; readonly value: unknown }
  | { readonly type: "failed"; readonly error: string }
  | { readonly type: "suspended" }
);

/**
 * Runs the program that an agent writes. It must be a sandbox: no network, no file system, no
 * access to the host process. The default is QuickJS in WebAssembly.
 */
export interface CodeRuntime {
  readonly run: (run: CodeRun) => Promise<CodeResult>;
}

export interface Email {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface EmailSender {
  readonly send: (email: Email) => Promise<void>;
}

export interface AuditEvent {
  readonly organizationId: string;
  readonly seq: number;
  readonly at: string;
  readonly actorType: "user" | "agent" | "system";
  readonly actorId: string | null;
  readonly actorName: string;
  readonly action: string;
  readonly target: string;
  readonly outcome: "ok" | "denied" | "error" | "pending";
  readonly detail: Readonly<Record<string, unknown>>;
  readonly hash: string;
}

/** Entries that the destination refuses for good. The server logs them and goes on. */
export interface AuditRejection {
  readonly rejected: number;
  readonly reason: string;
}

/** Receives a copy of every audit entry after it is in the database. */
export interface AuditSink {
  /**
   * The database keeps under this name which entries the sink has. A sink with a new name gets the
   * log from the first entry on. It can have letters, digits, `.`, `_` and `-`.
   */
  readonly name: string;
  /**
   * Gets up to 100 entries of one organization, the oldest first. When it fails, the same entries
   * come again. `signal` aborts after two minutes, or after 45 seconds in `/internal/maintain`.
   * After that, or a `TimeoutError` of your own, the entries come again in smaller batches.
   */
  readonly write: (
    events: ReadonlyArray<AuditEvent>,
    options: { readonly signal: AbortSignal },
  ) => Promise<AuditRejection | undefined> | Promise<void>;
}

/** Something that gives access or shows a secret, before it happens. */
export interface DecisionToConfirm {
  readonly organizationId: string;
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
  /** Such as `approval.approve`, `grant.create` or `secret.reveal`. */
  readonly action: string;
  /**
   * What it is about: a capability, an agent, a secret, a server or an email address. For
   * `grant.create` it can be up to 100 capabilities, separated by commas. A display that shows
   * only the start of it hides the others. `grant.everything` also ends the other grants for tools
   * and secrets.
   */
  readonly target: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Asks the person whose session made a decision whether it was them, for example on their phone.
 * Everything other than `true` refuses the decision, and so does no answer within 50 seconds.
 * `signal` aborts when nobody waits for the answer any more.
 */
export type ConfirmDecision = (
  decision: DecisionToConfirm,
  options: { readonly signal: AbortSignal },
) => Promise<boolean>;

/** The web app as static files. `access-layer/ui` exports the built one. */
export interface Ui {
  readonly serve: (request: {
    readonly pathname: string;
    readonly acceptEncoding: string;
  }) => Response;
}
