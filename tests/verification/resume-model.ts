import { init, killThreads, type Arith, type Bool, type Context, type Model } from "z3-solver";

type Action = "resume" | "approve" | "deny";

function lifecycle(z: Context) {
  function count(model: Model, expr: Arith) {
    const n = model.eval(expr, true);
    if (!z.isIntVal(n)) throw new Error("Expected an integer count");
    return Number(n.value());
  }
  const { Bool, Int } = z;
  const steps = [1, 2, 3].map((i) => ({
    approve: Bool.const(`approve_${i}`),
    deny: Bool.const(`deny_${i}`),
  }));
  const legal: Bool[] = [];
  const violations: Bool[] = [];
  const duplicate: Bool[] = [];
  const premature: Bool[] = [];
  const initial: { pending: Bool; requests: Arith; sent: Arith } = {
    pending: Bool.val(true),
    requests: Int.val(1),
    sent: Int.val(0),
  };
  const states = [initial];
  let before = initial;
  for (const [i, step] of steps.entries()) {
    const answer = z.Or(step.approve, step.deny);
    legal.push(z.Not(z.And(step.approve, step.deny)), z.Implies(answer, before.pending));

    // Only answering the first request can open another one. Both calls have identical arguments.
    const next = z.And(answer, before.requests.eq(1));
    const after = {
      pending: z.If(answer, next, before.pending),
      requests: before.requests.add(z.If(next, 1, 0)),
      sent: before.sent.add(z.If(step.approve, 1, 0)),
    };
    states.push(after);

    // Count decisions directly from the history, independently of the transitions.
    const prefix = steps.slice(0, i + 1);
    const accepted = z.Sum(Int.val(0), ...prefix.map((a) => z.If(a.approve, 1, 0)));
    const answered = accepted.add(z.Sum(Int.val(0), ...prefix.map((a) => z.If(a.deny, 1, 0))));
    const violates = ({ sent, pending, requests }: typeof initial) =>
      z.Or(
        sent.neq(accepted),
        pending.neq(answered.lt(2)),
        requests.neq(z.If(answered.lt(2), answered.add(1), 2)),
      );
    violations.push(violates(after));
    // Faulty replay repeats an earlier publish while the next one still waits.
    const repeat = z.And(before.pending, z.Not(answer), before.sent.gt(0));
    duplicate.push(violates({ ...after, sent: after.sent.add(z.If(repeat, 1, 0)) }));
    // A caught denial must let the program ask about the next call.
    premature.push(violates({ ...after, pending: z.And(after.pending, z.Not(step.deny)) }));
    before = after;
  }

  const inputs = steps.flatMap(({ approve, deny }) => [approve, deny]);
  return {
    legal,
    violation: z.Or(...violations),
    duplicate: z.Or(...duplicate),
    premature: z.Or(...premature),
    block: (model: Model) => z.Or(...inputs.map((input) => input.neq(model.eval(input, true)))),
    history: (model: Model) => ({
      actions: steps.map(({ approve, deny }): Action => {
        if (z.isTrue(model.eval(approve, true))) return "approve";
        return z.isTrue(model.eval(deny, true)) ? "deny" : "resume";
      }),
      checkpoints: states.map(({ pending, requests, sent }) => ({
        pending: z.isTrue(model.eval(pending, true)),
        requests: count(model, requests),
        sent: count(model, sent),
      })),
    }),
  };
}

export async function histories() {
  const api = await init();
  try {
    const context = new api.Context("main");
    const spec = lifecycle(context);
    const solver = new context.Solver();
    try {
      solver.set("timeout", 5_000);
      solver.add(...spec.legal);
      const witness = async (...conditions: Bool[]) => {
        const result = await solver.check(...conditions);
        if (result === "unknown") throw new Error(`Inconclusive: ${solver.reasonUnknown()}`);
        if (result === "unsat") return undefined;
        const model = solver.model();
        try {
          return { history: spec.history(model), block: spec.block(model) };
        } finally {
          model.release();
        }
      };
      const counterexample = await witness(spec.violation);
      if (counterexample)
        throw new Error(`Resume model violated: ${JSON.stringify(counterexample.history)}`);
      const duplicate = await witness(spec.duplicate);
      const premature = await witness(spec.premature);
      if (!duplicate || !premature) throw new Error("Expected a counterexample for each fault");

      const cases = [];
      for (;;) {
        const next = await witness();
        if (!next) return { cases, duplicate: duplicate.history, premature: premature.history };
        cases.push(next.history);
        solver.add(next.block);
      }
    } finally {
      solver.release();
    }
  } finally {
    await killThreads(api.em);
  }
}
