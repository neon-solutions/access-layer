# Verifying pause and resume

Run the model and the service checks together with Node.js 24 and pnpm.

```sh
pnpm exec vitest run tests/verification
```

The suite uses PGlite by default. Set `TEST_DATABASE_URL` to a disposable Postgres server to run the same checks there. The test account needs permission to create a database.

## What Z3 checks

The [model](../tests/verification/resume-model.ts) describes one program. It writes a note, then publishes twice with identical arguments. Each publish needs its own approval. The program catches a denial and continues.

Each of three steps resumes the program, optionally after a person approves or denies the outstanding request. After completion only a resume is legal. For every prefix of a legal history, Z3 looks for a transition that breaks one of the [replay rules](security.md#code-mode).

- The number of publishes sent equals the number of approvals.
- The program waits until it has two decisions.
- The first decision opens the second request. Resuming without a decision leaves the request count unchanged.

Z3 must find no counterexample (`unsat`). Two faulty versions must each produce a witness (`sat`). One repeats an approved publish while the second request waits. The other completes the program when it catches the first denial. An unknown result or a five-second solver timeout fails the suite.

## What runs on the services

The [test](../tests/verification/executions.test.ts) asks Z3 for every legal history, excluding each assignment before the next query. There are 19 histories. One has no decisions, six have one decision and twelve have two. Each starts a new program in QuickJS and rebuilds the execution service on every resume.

At all 76 checkpoints, the test compares the reply, approval IDs and statuses, and calls received by a local MCP server with the expected history. The server numbers its replies so the test can detect a repeated call or an answer in the wrong place. A resume after completion must return the same result and logs.

The proof covers the bounded model. The service checks exercise one sequential program with fixed grants, immediate pauses and decisions before expiry. Concurrent resumes, crashes, expiry, arbitrary programs and eventual completion fall outside these checks.
