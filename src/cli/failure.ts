import { Schema } from "effect";

/** Something the person at the terminal can fix. Only the message is printed. */
export class CliFailure extends Schema.TaggedError<CliFailure>()("CliFailure", {
  message: Schema.String,
}) {}
