import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";

import { Forbidden } from "../api/errors.ts";
import { CurrentViewer } from "../api/middleware.ts";
import { CONFIRMATION_HEADER, type Role } from "../api/schema.ts";
import type { Decider } from "../services/confirmations.ts";

export interface MemberContext extends Decider {
  readonly role: Role;
  readonly isAdmin: boolean;
}

/** The signed-in user as a member of their organization. */
export const member = Effect.gen(function* () {
  const viewer = yield* CurrentViewer;
  if (!viewer.membership) {
    return yield* new Forbidden({ message: "You are not a member of an organization" });
  }
  const { organizationId, role } = viewer.membership;
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const context: MemberContext = {
    organizationId,
    role,
    isAdmin: role !== "member",
    userId: viewer.userId,
    email: viewer.email,
    signedInAt: viewer.signedInAt,
    proof: headers[CONFIRMATION_HEADER],
    actor: { type: "user", id: viewer.userId, name: viewer.name },
  };
  return context;
});

export const admin = Effect.gen(function* () {
  const context = yield* member;
  if (!context.isAdmin) {
    return yield* new Forbidden({ message: "Only owners and admins can do this" });
  }
  return context;
});
