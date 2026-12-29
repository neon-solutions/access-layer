import { Schema } from "effect";

import { PasskeyRequest } from "./schema.ts";

/** Errors that cross the HTTP API. Every message is safe to show to the caller. */

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class Conflict extends Schema.TaggedError<Conflict>()(
  "Conflict",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/**
 * The person has to confirm this with a passkey. Send the same request again with the answer of
 * the passkey in the header `x-access-layer-confirmation`.
 */
export class ConfirmationRequired extends Schema.TaggedError<ConfirmationRequired>()(
  "ConfirmationRequired",
  { message: Schema.String, passkey: PasskeyRequest },
  { httpApiStatus: 403 },
) {}

/** The call needs a person to approve it. Repeat the same call once it is approved. */
export class ApprovalPending extends Schema.TaggedError<ApprovalPending>()(
  "ApprovalPending",
  { message: Schema.String, approvalId: Schema.String, approvalUrl: Schema.String },
  { httpApiStatus: 409 },
) {}

/** The downstream MCP server failed or refused the call. */
export class UpstreamError extends Schema.TaggedError<UpstreamError>()(
  "UpstreamError",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

/** The database or the secret store failed. The cause is in the server log. */
export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "Unavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

/** The secret passed its expiry date. Somebody has to renew it. */
export class SecretExpired extends Schema.TaggedError<SecretExpired>()(
  "SecretExpired",
  { message: Schema.String },
  { httpApiStatus: 410 },
) {}
