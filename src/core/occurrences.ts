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

const NO_CODE = -1;

/**
 * Finds every occurrence of the values, also when one starts inside another one. This is the
 * algorithm of Aho and Corasick: it reads a text once for all values, so the time grows neither
 * with their number nor with the number of occurrences.
 *
 * Each start of a value has a number, and 0 is the empty one. A value shares the numbers of the
 * starts that an earlier value has, and the rest get the next ones. So most of the search fits into
 * arrays, which need 20 bytes for a character.
 */
export const finderOf = (values: ReadonlyArray<string>) => {
  const size = values.reduce((sum, value) => sum + value.length, 1);
  /** The last character of a start, unless it is in `branches`. Without it, it is the one before. */
  const codes = new Int32Array(size + 1).fill(NO_CODE);
  /** Where a value goes on in another way than the earlier ones, by the next character. */
  const branches = new Map<number, Map<number, number>>();
  const lengths = new Uint32Array(size);
  /** The longest end of a start that is a start, too. */
  const shorter = new Uint32Array(size);
  /** The length of the longest value that a start ends with. */
  const found = new Uint32Array(size);

  const longerWith = (start: number, code: number) =>
    codes[start + 1] === code ? start + 1 : branches.get(start)?.get(code);
  /** The longest end of a text that is a start, after the next character. */
  const after = (start: number, code: number) => {
    let at = start;
    let next = longerWith(at, code);
    while (next === undefined && at > 0) {
      at = shorter[at] ?? 0;
      next = longerWith(at, code);
    }
    return next ?? 0;
  };

  let last = 0;
  for (const value of values) {
    let start = 0;
    let index = 0;
    // After its end, a value has the code `NaN`, and nothing goes on with that.
    for (let next; (next = longerWith(start, value.charCodeAt(index))); index += 1) start = next;
    if (index < value.length) {
      // The rest is new. Its first character is a branch, and the others follow it in `codes`.
      const longer = branches.get(start) ?? new Map<number, number>();
      branches.set(start, longer.set(value.charCodeAt(index), last + 1));
      for (const from = index; index < value.length; index += 1) {
        last += 1;
        lengths[last] = index + 1;
        if (index > from) codes[last] = value.charCodeAt(index);
      }
      start = last;
    }
    found[start] = value.length;
  }

  // From short to long, because `after` needs what is known about shorter ones.
  const queue = new Uint32Array(size);
  let queued = 1;
  const enqueue = (start: number, code: number, longer: number) => {
    queue[queued] = longer;
    queued += 1;
    const end = start === 0 ? 0 : after(shorter[start] ?? 0, code);
    shorter[longer] = end;
    found[longer] ||= found[end] ?? 0;
  };
  for (const start of queue.subarray(0, last + 1)) {
    const code = codes[start + 1] ?? NO_CODE;
    if (code !== NO_CODE) enqueue(start, code, start + 1);
    for (const [other, longer] of branches.get(start) ?? []) enqueue(start, other, longer);
  }

  const isWhole = (start: number) => codes[start + 1] === NO_CODE && !branches.has(start);

  return (text: string) => {
    const stretches: Array<Stretch> = [];
    let start = 0;
    for (let at = 0; at < text.length; at += 1) {
      start = after(start, text.charCodeAt(at));
      const length = found[start] ?? 0;
      if (length > 0) add(stretches, { start: at + 1 - length, end: at + 1 });
    }
    // Nothing can follow in a whole value, but its end can be the start of another one.
    while (start > 0 && isWhole(start)) start = shorter[start] ?? 0;
    return {
      /** They can overlap. */
      stretches,
      /** How many characters at the end of the text can be the start of a value. */
      unfinished: lengths[start] ?? 0,
    };
  };
};

/** What has a meaning in a regular expression. */
const SYNTAX = /[$()*+.?[\\\]^{|}]/gu;

/**
 * Like `finderOf`, for texts that usually have none of the values. It reads the values only when a
 * text has the first characters of one. No value has fewer than `shortest`.
 */
export const lazyFinderOf = (values: ReadonlyArray<string>, shortest: number) => {
  if (values.length === 0) return () => [];
  const starts = new Set(values.map((value) => value.slice(0, shortest)));
  // It has no `u`, because a start can end in the middle of a character of two units.
  const hasStart = new RegExp(
    [...starts].map((start) => start.replaceAll(SYNTAX, "\\$&")).join("|"),
  );
  let find: ReturnType<typeof finderOf> | undefined;
  return (text: string): ReadonlyArray<Stretch> =>
    hasStart.test(text) ? (find ??= finderOf(values))(text).stretches : [];
};
