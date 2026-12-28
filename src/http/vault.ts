import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { AccessLayerApi } from "../api/api.ts";
import { DEFAULT_PROJECT, secretPath } from "../core/references.ts";
import { Audit } from "../services/audit.ts";
import { Secrets } from "../services/secrets.ts";
import { admin, member } from "./session.ts";

export const vaultHandlers = HttpApiBuilder.group(
  AccessLayerApi,
  "vault",
  Effect.fn(function* (handlers) {
    const secrets = yield* Secrets;
    const audit = yield* Audit;
    return handlers.handleAll({
      projects: () => Effect.flatMap(member, secrets.projects),
      createProject: ({ payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.createProject({ ...payload, organizationId, actor }),
        ),
      updateProject: ({ params, payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.updateProject({ ...payload, slug: params.slug, organizationId, actor }),
        ),
      removeProject: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.removeProject({ slug: params.slug, organizationId, actor }),
        ),
      secrets: () => Effect.flatMap(member, secrets.list),
      createSecret: ({ payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.create({
            ...payload,
            project: payload.project ?? DEFAULT_PROJECT,
            organizationId,
            actor,
          }),
        ),
      updateSecret: ({ params, payload }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.update({ ...payload, ...params, organizationId, actor }),
        ),
      revealSecret: Effect.fn("http.reveal_secret")(function* ({ params }) {
        const { organizationId, actor } = yield* admin;
        const { value } = yield* secrets.read({ ...params, organizationId });
        yield* audit.record({
          organizationId,
          actor,
          action: "secret.reveal",
          target: secretPath(params.project, params.name),
        });
        return { value };
      }),
      removeSecret: ({ params }) =>
        Effect.flatMap(admin, ({ organizationId, actor }) =>
          secrets.remove({ ...params, organizationId, actor }),
        ),
    });
  }),
);
