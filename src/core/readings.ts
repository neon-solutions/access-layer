/** What a text stands for. A place inside of what an escape stands for belongs to the escape. */
export interface Reading {
  readonly text: string;
  /** Where the character at this index starts in the original text. */
  readonly startOf: (index: number) => number;
  /** Where the character before this index ends there. */
  readonly endOf: (index: number) => number;
}

export const readPlain = (text: string): Reading => ({
  text,
  startOf: (index) => index,
  endOf: (index) => index,
});

export interface Notation {
  /**
   * What stands for something else that is not longer. The first group matches the end of a text
   * when the next characters decide what it stands for.
   */
  readonly escapes: RegExp;
  readonly meaningOf: (escape: string) => string;
}

/** Leaves out an unfinished end when the text `continues`. Otherwise it stands for itself. */
export const readAs = (
  { escapes, meaningOf }: Notation,
  written: string,
  continues?: boolean,
): Reading => {
  const starts = new Uint32Array(written.length + 1);
  let text = "";
  let at = 0;
  let end = written.length;
  /** Also notes that `next` is where the following character starts. */
  const copyTo = (next: number) => {
    for (let index = at; index <= next; index += 1) starts[text.length + index - at] = index;
    text += written.slice(at, next);
    at = next;
  };
  for (const { 0: escape, 1: unfinished, index } of written.matchAll(escapes)) {
    if (unfinished !== undefined) {
      if (continues) end = index;
      break;
    }
    copyTo(index);
    const meaning = meaningOf(escape);
    starts.fill(index, text.length, text.length + meaning.length);
    text += meaning;
    at = index + escape.length;
  }
  copyTo(end);
  const startOf = (position: number) => starts[position] ?? end;
  const endOf = (position: number): number =>
    startOf(position) === startOf(position - 1) ? endOf(position + 1) : startOf(position);
  return { text, startOf, endOf };
};

/** Libraries disagree about the characters that they escape in a JSON string. */
export const JSON_STRING: Notation = {
  // Two numbers together can stand for one character. Only their digits can be capital letters.
  escapes:
    /\\u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|((?:\\u[dD][89abAB][\da-fA-F]{2})?\\(?:u[\da-fA-F]{0,3})?$|\\u[dD][89abAB][\da-fA-F]{2}$)|\\u[\da-fA-F]{4}|\\["\\/bfnrt]/gu,
  meaningOf: (escape) => String(JSON.parse(`"${escape}"`)),
};
