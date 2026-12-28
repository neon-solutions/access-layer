import { Effect } from "effect";

import { Forbidden } from "../api/errors.ts";
import { CurrentViewer } from "../api/middleware.ts";
import type { Role } from "../api/schema.ts";
import type { Actor } from "../services/audit.ts";

export interface MemberContext {
  readonly organizationId: string;
  readonly role: Role;
  readonly isAdmin: boolean;
  readonly userId: string;
  readonly actor: Actor;
}

/** The signed-in user as a member of their organization. */
export const member = Effect.gen(function* () {
  const viewer = yield* CurrentViewer;
  if (!viewer.membership) {
    return yield* new Forbidden({ message: "You are not a member of an organization" });
  }
  const { organizationId, role } = viewer.membership;
  const context: MemberContext = {
    organizationId,
    role,
    isAdmin: role !== "member",
    userId: viewer.userId,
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
