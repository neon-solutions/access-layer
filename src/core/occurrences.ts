/** From the first character to the one after the last. */
export interface Stretch {
  readonly start: number;
  readonly end: number;
}

/** Adds a stretch. One that overlaps or touches the last joins it. */
const add = (stretches: Array<Stretch>, next: Stretch) => {
  const last = stretches.at(-1);
  if (last && next.start <= last.end) {
    stretches[stretches.length - 1] = {
      start: Math.min(last.start, next.start),
      end: Math.max(last.end, next.end),
    };
  } else {
    stretches.push(next);
  }
  return stretches;
};

/** Joins stretches that overlap or touch, and sorts them. */
export const joined = (stretches: ReadonlyArray<Stretch>) =>
  stretches.toSorted((a, b) => a.start - b.start).reduce<Array<Stretch>>(add, []);

/** The longest end of the text so far that is the start of a value. */
interface State {
  readonly id: number;
  readonly length: number;
  /** The values with this start are from here to the one before `to`, in the sorted list. */
  readonly from: number;
  readonly to: number;
  /** The next shorter end of the text that is the start of a value. */
  readonly shorter?: State;
  /** The length of the longest value that ends here. */
  readonly found?: number | undefined;
}

/** The first number from `from` to `to` that is late enough. After it, all are. */
const firstOf = (from: number, to: number, isLate: (at: number) => boolean) => {
  let [low, high] = [from, to];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (isLate(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
};

/**
 * Finds every occurrence of the values, also when one starts inside another one. It reads the text
 * once for all values, and the time does not grow with the number of occurrences. This is the
 * algorithm of Aho and Corasick, but a state exists only after a text led to it.
 */
export const finderOf = (values: ReadonlyArray<string>) => {
  const sorted = [...new Set(values)].filter((value) => value !== "").toSorted();
  const valueAt = (index: number) => sorted[index] ?? "";
  const start: State = { id: 0, length: 0, from: 0, to: sorted.length };
  /** Most characters of a text are not the first one of a value. */
  const isFirst = new Uint8Array(0x1_00_00);
  for (const value of sorted) isFirst[value.charCodeAt(0)] = 1;
  let states = 1;
  const known = new Map<number, State | undefined>();

  const makeLonger = (state: State, code: number): State | undefined => {
    // Where a value ends, this is `NaN`, so the value comes before all that go on.
    const codeAt = (index: number) => valueAt(index).charCodeAt(state.length);
    const from = firstOf(state.from, state.to, (index) => codeAt(index) >= code);
    const to = firstOf(from, state.to, (index) => codeAt(index) > code);
    if (from === to) return undefined;
    const length = state.length + 1;
    const shorter = state.shorter ? after(state.shorter, code) : start;
    const found = valueAt(from).length === length ? length : shorter.found;
    return { id: states++, length, from, to, shorter, found };
  };
  const longerWith = (state: State, code: number) => {
    const key = state.id * 0x1_00_00 + code;
    if (!known.has(key)) known.set(key, makeLonger(state, code));
    return known.get(key);
  };
  const after = (state: State, code: number): State => {
    for (let at: State | undefined = state; at; at = at.shorter) {
      const next = longerWith(at, code);
      if (next) return next;
    }
    return start;
  };

  return (text: string) => {
    const stretches: Array<Stretch> = [];
    let state = start;
    for (let at = 0; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (state === start && isFirst[code] === 0) continue;
      state = after(state, code);
      if (state.found) add(stretches, { start: at + 1 - state.found, end: at + 1 });
    }
    // The end can be a whole value and still the start of a longer one.
    while (state.shorter && valueAt(state.to - 1).length === state.length) state = state.shorter;
    return {
      /** They can overlap, and are in no order. */
      stretches,
      /** How many characters at the end of the text can be the start of a value. */
      unfinished: state.length,
    };
  };
};
