import { Stream } from "effect";

import { finderOf, joined } from "../core/occurrences.ts";
import { inJson, SHORTEST_SECRET } from "../core/references.ts";

/** One byte per character, so that a value split across chunks still matches. */
const toBytes = (value: string) => Buffer.from(value, "utf8").toString("latin1");

/** How programs usually print a value. */
const forms = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64");
  return [
    value,
    base64,
    base64.replace(/=+$/u, ""),
    bytes.toString("base64url"),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    inJson(value),
    // Programs print keys and certificates line by line.
    ...value.split(/\r?\n/u).map((line) => line.trim()),
  ];
};

/** What the program printed, and where each character of `text` starts in it. */
interface Reading {
  readonly text: string;
  readonly startOf: (index: number) => number;
}

const decoded = (character: string) => String.fromCharCode(Number.parseInt(character.slice(1), 16));

/** Reads every `%` with a number as the character that it stands for, and `+` as `plus`. */
const readUrl = (printed: string, plus: string, final: boolean): Reading => {
  // The next characters decide what an unfinished number is.
  const end = final ? -1 : printed.search(/%[\da-f]?$/iu);
  const known = end === -1 ? printed : printed.slice(0, end);
  const characters = [...known.matchAll(/%[\da-f]{2}|[^]/giu)];
  return {
    text: characters
      .map(([written]) =>
        written.length === 3 ? decoded(written) : written === "+" ? plus : written,
      )
      .join(""),
    startOf: (index) => characters[index]?.index ?? known.length,
  };
};

/**
 * Programs disagree about the characters that have to be numbers in a URL, and about spaces. So
 * the values are searched in what a URL means, too.
 */
const readingsOf = (printed: string, final: boolean): ReadonlyArray<Reading> => [
  { text: printed, startOf: (index) => index },
  ...(/[%+]/u.test(printed) ? [readUrl(printed, "+", final)] : []),
  ...(printed.includes("+") ? [readUrl(printed, " ", final)] : []),
];

export interface Masker {
  readonly push: (chunk: Uint8Array) => Uint8Array;
  readonly end: () => Uint8Array;
}

/**
 * Replaces the values in a stream of bytes. A chunk that ends with the start of a value is held
 * back until the next one shows whether it is that value.
 */
export const makeMasker = (values: ReadonlyArray<string>): Masker => {
  const find = finderOf(
    values
      .flatMap(forms)
      .filter((form) => form.length >= SHORTEST_SECRET)
      .map(toBytes)
      // A password in a URL keeps a `%` as it is, so its `%23` reads as `#` like all others.
      .flatMap((form) => [form, form.replaceAll(/%[\da-f]{2}/giu, decoded)]),
  );
  let rest = "";
  /** How many characters of `rest` belong to a value that `***` stands for already. */
  let hidden = 0;
  let endsWithMask = false;

  const mask = (text: string, final: boolean) => {
    const found = readingsOf(text, final).map((reading) => {
      const { stretches, unfinished } = find(reading.text);
      return {
        stretches: stretches.map(({ start, end }) => ({
          start: reading.startOf(start),
          end: reading.startOf(end),
        })),
        held: reading.startOf(reading.text.length - unfinished),
      };
    });
    const stretches = joined(found.flatMap((each) => each.stretches));
    const held = final ? text.length : Math.min(...found.map((each) => each.held));
    let output = "";
    let at = hidden;
    for (const { start, end } of stretches) {
      if (start >= held) break;
      if (start > at) endsWithMask = false;
      output += `${text.slice(at, start)}${endsWithMask ? "" : "***"}`;
      endsWithMask = true;
      at = Math.max(at, end);
    }
    if (at < held) {
      output += text.slice(at, held);
      endsWithMask = false;
    }
    hidden = Math.max(0, at - held);
    rest = text.slice(held);
    return output;
  };

  return {
    push: (chunk) =>
      Buffer.from(mask(rest + Buffer.from(chunk).toString("latin1"), false), "latin1"),
    end: () => Buffer.from(mask(rest, true), "latin1"),
  };
};

export const maskStream =
  (values: ReadonlyArray<string>) =>
  <E, R>(stream: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, E, R> =>
    Stream.suspend(() => {
      const masker = makeMasker(values);
      return stream.pipe(
        Stream.map(masker.push),
        Stream.concat(Stream.suspend(() => Stream.succeed(masker.end()))),
        Stream.filter((chunk) => chunk.length > 0),
      );
    });
