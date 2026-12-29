import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";

import type { ConfirmDecision } from "../adapters/contracts.ts";
import { ConfirmationRequired, Forbidden, NotFound, type Unavailable } from "../api/errors.ts";
import {
  type NewPasskey,
  type Passkey,
  PASSKEY_ALGORITHMS,
  PasskeyProof,
  type PasskeySetup,
} from "../api/schema.ts";
import { Settings } from "../config.ts";
import { canonicalJson } from "../core/json.ts";
import { hash, randomToken } from "../core/keyring.ts";
import { firstOr, isoDate, isoDateOrNull, jsonb, onlyRow, orUnavailable } from "../db/helpers.ts";
import { type Actor, Audit, operatorActor } from "./audit.ts";

/** How long a person can take to answer the prompt of their device. */
const CHALLENGE_MS = 5 * 60_000;
/** Shorter than hosts and browsers wait for an answer. */
const CUSTOM_TIMEOUT = "50 seconds";
/** Whoever starts to use passkeys must have just signed in. */
const FRESH_MS = 10 * 60_000;
const ADD_PASSKEY = "passkey.add";

/** The person who decides, and what their request brought along. */
export interface Decider {
  readonly organizationId: string;
  readonly userId: string;
  readonly email: string;
  readonly signedInAt: Date;
  readonly actor: Actor;
  /** The answer of the passkey, from the header `CONFIRMATION_HEADER`. */
  readonly proof: string | undefined;
}

interface Decision {
  readonly by: Decider;
  /** The name that the audit log uses, such as `approval.approve`. */
  readonly action: string;
  readonly target: string;
  /** What a person should know before they agree. Never a secret value. */
  readonly detail?: Readonly<Record<string, unknown>>;
  /** Everything that decides what happens. A proof for one request does not work for another. */
  readonly request: unknown;
}

interface PasskeyRow {
  readonly id: string;
  readonly name: string;
  readonly public_key: string;
  readonly counter: number;
  readonly transports: ReadonlyArray<string>;
  readonly created_at: Date;
  readonly last_used_at: Date | null;
}

const toPasskey = (row: PasskeyRow): Passkey => ({
  id: row.id,
  name: row.name,
  createdAt: isoDate(row.created_at),
  lastUsedAt: isoDateOrNull(row.last_used_at),
});

const ClientData = Schema.fromJsonString(Schema.Struct({ challenge: Schema.String }));

const bytes = (base64url: string) => new Uint8Array(Buffer.from(base64url, "base64url"));

class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  cause: Schema.Defect(),
}) {}

const refused = new Forbidden({ message: "The passkey did not confirm this. Try again." });

/**
 * Whether a person really made a decision. A session is not enough, because an agent that
 * controls the browser of a person has it too. By default, people who have a passkey confirm with
 * it, and the others decide with their session alone.
 */
export class Confirmations extends Context.Service<
  Confirmations,
  {
    /** Call this before a change that gives somebody access or shows a secret. */
    readonly confirm: (
      decision: Decision,
    ) => Effect.Effect<void, ConfirmationRequired | Forbidden | Unavailable>;
    readonly passkeys: (input: {
      readonly userId: string;
    }) => Effect.Effect<ReadonlyArray<Passkey>, Unavailable>;
    /** What the browser needs to create a passkey. */
    readonly startPasskey: (input: {
      readonly by: Decider;
    }) => Effect.Effect<PasskeySetup, ConfirmationRequired | Forbidden | Unavailable>;
    readonly addPasskey: (
      input: NewPasskey & { readonly by: Decider },
    ) => Effect.Effect<Passkey, Forbidden | Unavailable>;
    readonly removePasskey: (input: {
      readonly by: Decider;
      readonly id: string;
    }) => Effect.Effect<void, ConfirmationRequired | Forbidden | NotFound | Unavailable>;
    /** For an operator, when somebody lost their passkeys. Returns how many there were. */
    readonly removeAll: (input: {
      readonly email: string;
    }) => Effect.Effect<number, NotFound | Unavailable>;
  }
>()("access-layer/Confirmations") {
  static readonly make = ({ confirmDecision }: { confirmDecision: ConfirmDecision | undefined }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const audit = yield* Audit;
      const { baseUrl } = yield* Settings;
      const rpId = new URL(baseUrl).hostname;

      const rowsOf = Effect.fn("confirmations.passkeys_of")(
        (userId: string) =>
          sql<PasskeyRow>`select * from al_passkey where user_id = ${userId} order by created_at`,
        orUnavailable("Reading the passkeys"),
      );

      /** A challenge works once, for this person and this purpose. */
      const newChallenge = Effect.fn("confirmations.new_challenge")(function* (
        userId: string,
        purpose: string,
      ) {
        const challenge = randomToken();
        const expiresAt = new Date((yield* Clock.currentTimeMillis) + CHALLENGE_MS);
        yield* sql`insert into al_challenge (challenge, user_id, purpose, expires_at)
          values (${challenge}, ${userId}, ${purpose}, ${expiresAt})`.pipe(
          orUnavailable("Preparing the passkey"),
        );
        return challenge;
      });

      /** Takes the challenge that a device signed, if it is one of ours for this purpose. */
      const takeChallenge = Effect.fn("confirmations.take_challenge")(function* (
        clientDataJSON: string,
        userId: string,
        purpose: string,
      ) {
        const { challenge } = yield* Schema.decodeEffect(ClientData)(
          Buffer.from(clientDataJSON, "base64url").toString("utf8"),
        ).pipe(Effect.mapError(() => refused));
        const now = new Date(yield* Clock.currentTimeMillis);
        const taken = yield* sql<{ challenge: string }>`delete from al_challenge
          where challenge = ${challenge} and user_id = ${userId} and purpose = ${purpose}
            and expires_at > ${now} returning challenge`.pipe(
          orUnavailable("Checking the passkey"),
        );
        yield* firstOr(taken, refused);
        return challenge;
      });

      const askElsewhere = Effect.fn("confirmations.ask_elsewhere")(function* (
        ask: ConfirmDecision,
        { by, action, target, detail = {} }: Decision,
      ) {
        const { organizationId, userId, email, actor } = by;
        const user = { id: userId, name: actor.name, email };
        // Adapters can be JavaScript without types.
        const agreed = yield* Effect.tryPromise<unknown, CheckFailed>({
          try: (signal) => ask({ organizationId, user, action, target, detail }, { signal }),
          catch: (cause) => new CheckFailed({ cause }),
        }).pipe(
          Effect.timeoutOrElse({ duration: CUSTOM_TIMEOUT, orElse: () => Effect.succeed(false) }),
          orUnavailable("Asking for the confirmation"),
        );
        if (agreed !== true) return yield* new Forbidden({ message: "Nobody confirmed this" });
        return yield* audit.record({
          organizationId,
          actor,
          action: "decision.confirm",
          target,
          detail: { action },
        });
      });

      const confirm: Confirmations["Service"]["confirm"] = Effect.fn("confirmations.confirm")(
        function* (decision) {
          if (confirmDecision) return yield* askElsewhere(confirmDecision, decision);
          const { by, action, target, request } = decision;
          const passkeys = yield* rowsOf(by.userId);
          if (passkeys.length === 0) return;
          const { organizationId } = by;
          const purpose = yield* hash(canonicalJson({ organizationId, action, target, request }));
          if (by.proof === undefined) {
            return yield* new ConfirmationRequired({
              message: "Confirm this with your passkey",
              passkey: {
                challenge: yield* newChallenge(by.userId, purpose),
                rpId,
                userVerification: "required",
                allowCredentials: passkeys.map(({ id, transports }) => ({
                  type: "public-key",
                  id,
                  transports,
                })),
              },
            });
          }
          const { id, ...response } = yield* Schema.decodeEffect(
            Schema.fromJsonString(PasskeyProof),
          )(by.proof).pipe(Effect.mapError(() => refused));
          const challenge = yield* takeChallenge(response.clientDataJSON, by.userId, purpose);
          const passkey = yield* firstOr(
            passkeys.filter((row) => row.id === id),
            refused,
          );
          const { verified, authenticationInfo } = yield* Effect.tryPromise({
            try: () =>
              verifyAuthenticationResponse({
                response: {
                  id,
                  rawId: id,
                  type: "public-key",
                  response,
                  clientExtensionResults: {},
                },
                expectedChallenge: challenge,
                expectedOrigin: baseUrl,
                expectedRPID: rpId,
                credential: {
                  id,
                  publicKey: bytes(passkey.public_key),
                  counter: Number(passkey.counter),
                },
                requireUserVerification: true,
              }),
            catch: () => refused,
          });
          if (!verified) return yield* refused;
          const now = new Date(yield* Clock.currentTimeMillis);
          yield* sql`update al_passkey set counter = ${authenticationInfo.newCounter},
            last_used_at = ${now} where id = ${id} and counter = ${passkey.counter}
            returning id`.pipe(
            orUnavailable("Saving the passkey"),
            // Somebody removed it in the meantime, or it signed something else.
            Effect.flatMap((saved) => firstOr(saved, refused)),
            Effect.andThen(
              audit.record({
                organizationId,
                actor: by.actor,
                action: "decision.confirm",
                target,
                detail: { action, passkey: passkey.name },
              }),
            ),
            audit.together,
          );
        },
      );

      return Confirmations.of({
        confirm,
        passkeys: Effect.fn("confirmations.passkeys")(({ userId }) =>
          Effect.map(rowsOf(userId), (rows) => rows.map(toPasskey)),
        ),
        startPasskey: Effect.fn("confirmations.start_passkey")(function* ({ by }) {
          if (confirmDecision) {
            return yield* new Forbidden({ message: "This server confirms decisions elsewhere" });
          }
          const passkeys = yield* rowsOf(by.userId);
          const now = yield* Clock.currentTimeMillis;
          // The first one has no other to confirm it, and an agent in the browser has no password.
          if (passkeys.length === 0 && by.signedInAt.getTime() < now - FRESH_MS) {
            return yield* new Forbidden({
              message: "Sign out and in again to add your first passkey",
            });
          }
          yield* confirm({ by, action: ADD_PASSKEY, target: by.email, request: {} });
          return {
            challenge: yield* newChallenge(by.userId, ADD_PASSKEY),
            rp: { id: rpId, name: "access-layer" },
            user: {
              id: Buffer.from(by.userId).toString("base64url"),
              name: by.email,
              displayName: by.actor.name,
            },
            pubKeyCredParams: PASSKEY_ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
            excludeCredentials: passkeys.map(({ id, transports }) => ({
              type: "public-key",
              id,
              transports,
            })),
            authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
          };
        }),
        addPasskey: Effect.fn("confirmations.add_passkey")(function* ({
          by,
          name,
          id,
          clientDataJSON,
          attestationObject,
          transports,
        }) {
          const challenge = yield* takeChallenge(clientDataJSON, by.userId, ADD_PASSKEY);
          const { registrationInfo } = yield* Effect.tryPromise({
            try: () =>
              verifyRegistrationResponse({
                response: {
                  id,
                  rawId: id,
                  type: "public-key",
                  response: { clientDataJSON, attestationObject },
                  clientExtensionResults: {},
                },
                expectedChallenge: challenge,
                expectedOrigin: baseUrl,
                expectedRPID: rpId,
                requireUserVerification: true,
                supportedAlgorithmIDs: [...PASSKEY_ALGORITHMS],
              }),
            catch: () => refused,
          });
          if (!registrationInfo) return yield* refused;
          const { credential } = registrationInfo;
          const now = new Date(yield* Clock.currentTimeMillis);
          const row = yield* sql<PasskeyRow>`insert into al_passkey
            (id, user_id, name, public_key, counter, transports, created_at)
            values (${credential.id}, ${by.userId}, ${name},
              ${Buffer.from(credential.publicKey).toString("base64url")}, ${credential.counter},
              ${jsonb(sql, transports)}, ${now}) returning *`.pipe(
            Effect.flatMap(onlyRow),
            orUnavailable("Saving the passkey"),
          );
          yield* audit.record({
            organizationId: by.organizationId,
            actor: by.actor,
            action: ADD_PASSKEY,
            target: name,
          });
          return toPasskey(row);
        }, audit.together),
        removePasskey: Effect.fn("confirmations.remove_passkey")(function* ({ by, id }) {
          const missing = new NotFound({ message: "You have no such passkey" });
          const { name } = yield* firstOr(
            (yield* rowsOf(by.userId)).filter((row) => row.id === id),
            missing,
          );
          const action = "passkey.remove";
          yield* confirm({ by, action, target: name, request: { id } });
          yield* sql`delete from al_passkey where id = ${id} and user_id = ${by.userId}`.pipe(
            orUnavailable("Removing the passkey"),
            Effect.andThen(
              audit.record({
                organizationId: by.organizationId,
                actor: by.actor,
                action,
                target: name,
              }),
            ),
            audit.together,
          );
        }),
        removeAll: Effect.fn("confirmations.remove_all")(function* ({ email }) {
          const users = yield* sql<{ id: string }>`select id from "user"
            where lower(email) = ${email.toLowerCase()}`.pipe(orUnavailable("Reading the user"));
          const user = yield* firstOr(
            users,
            new NotFound({ message: `Nobody has the address ${email}` }),
          );
          const removed = yield* sql`delete from al_passkey where user_id = ${user.id}
            returning id`.pipe(orUnavailable("Removing the passkeys"));
          const memberships = yield* sql<{ organizationId: string }>`select "organizationId"
            from member where "userId" = ${user.id}`.pipe(orUnavailable("Reading the user"));
          yield* Effect.forEach(
            memberships,
            ({ organizationId }) =>
              audit.record({
                organizationId,
                actor: operatorActor,
                action: "passkey.remove_all",
                target: email,
                detail: { passkeys: removed.length },
              }),
            { discard: true },
          );
          return removed.length;
        }, audit.together),
      });
    });

  static readonly layer = (options: { confirmDecision: ConfirmDecision | undefined }) =>
    Layer.effect(this, this.make(options));
}
