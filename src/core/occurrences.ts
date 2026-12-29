/** From the first character to the one after the last. */
export interface Stretch {
  readonly start: number;
  readonly end: number;
}

/** For each length of a start of `value`: how long the longest start is that it also ends with. */
const overlapsOf = (value: string) => {
  const overlaps = new Uint32Array(value.length);
  let length = 0;
  for (const index of overlaps.subarray(1).keys()) {
    const at = index + 1;
    while (length > 0 && value[at] !== value[length]) length = overlaps[length - 1] ?? 0;
    if (value[at] === value[length]) length += 1;
    overlaps[at] = length;
  }
  return overlaps;
};

/** Adds a stretch that starts after the others. One that overlaps or touches the last joins it. */
const add = (stretches: Array<Stretch>, next: Stretch) => {
  const last = stretches.at(-1);
  if (last && next.start <= last.end) {
    stretches[stretches.length - 1] = { start: last.start, end: Math.max(last.end, next.end) };
  } else {
    stretches.push(next);
  }
  return stretches;
};

/** Joins stretches that overlap or touch, and sorts them. */
export const joined = (stretches: ReadonlyArray<Stretch>) =>
  stretches.toSorted((a, b) => a.start - b.start).reduce<Array<Stretch>>(add, []);

const makeSearch = (value: string) => {
  let known: Uint32Array | undefined;
  return (text: string) => {
    const overlaps = (known ??= overlapsOf(value));
    const stretches: Array<Stretch> = [];
    /** How many characters of the value the text before `at` ends with. */
    let length = 0;
    const read = (at: number) => {
      while (length > 0 && text[at] !== value[length]) length = overlaps[length - 1] ?? 0;
      if (text[at] === value[length]) length += 1;
      if (length === value.length) {
        add(stretches, { start: at + 1 - length, end: at + 1 });
        length = overlaps[length - 1] ?? 0;
      }
    };
    for (let at = 0; at < text.length; at += 1) {
      if (length === 0) {
        const next = text.indexOf(value, at);
        // Without another one, only the end of the text can still be the start of the value.
        at = next === -1 ? Math.max(at, text.length - value.length) : next;
      }
      read(at);
    }
    return { stretches, unfinished: length };
  };
};

/**
 * Finds every occurrence of the values, also when one starts inside another one. The time grows
 * with the length of the text and not with the number of occurrences.
 */
export const finderOf = (values: ReadonlyArray<string>) => {
  const searches = [...new Set(values)].filter((value) => value !== "").map(makeSearch);
  return (text: string) => {
    const found = searches.map((search) => search(text));
    return {
      stretches: joined(found.flatMap(({ stretches }) => stretches)),
      /** How many characters at the end of the text can be the start of a value. */
      unfinished: Math.max(0, ...found.map(({ unfinished }) => unfinished)),
    };
  };
};
