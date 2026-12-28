import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { Audit } from "../services/audit.ts";
import { admin } from "./session.ts";

export const auditHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "audit",
  Effect.fn(function* (handlers) {
    const audit = yield* Audit;
    return handlers.handleAll({
      list: ({ query }) =>
        Effect.flatMap(admin, ({ organizationId }) =>
          audit.list({ ...query, organizationId, limit: query.limit ?? 100 }),
        ),
      verify: () => Effect.flatMap(admin, audit.verify),
    });
  }),
);
