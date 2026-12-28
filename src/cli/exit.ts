import { Runtime, Schema } from "effect";

/** Ends the CLI with this exit code and prints nothing. */
export class ExitWith extends Schema.TaggedError<ExitWith>()("ExitWith", { code: Schema.Number }) {
  readonly [Runtime.errorExitCode] = this.code;
  readonly [Runtime.errorReported] = false;
}
