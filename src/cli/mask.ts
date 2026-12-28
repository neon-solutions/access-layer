import { Stream } from "effect";

import { finderOf, joined } from "../core/occurrences.ts";
import { JSON_STRING, readAs, type Notation, type Reading } from "../core/readings.ts";
import { SHORTEST_SECRET } from "../core/references.ts";

/** One byte per character, so that a value split across chunks still matches. */
const toBytes = (value: string) => Buffer.from(value, "utf8").toString("latin1");

const isLong = (value: string) => value.length >= SHORTEST_SECRET;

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
    // Programs put JSON into URLs.
    JSON.stringify(value).slice(1, -1),
    // Programs print keys and certificates line by line.
    ...value
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(isLong),
  ];
};

const decoded = (number: string) => String.fromCharCode(Number.parseInt(number.slice(1), 16));

const URL_TEXT: Notation = {
  escapes: /%[\da-f]{2}|(%[\da-f]?$)/giu,
  meaningOf: decoded,
};
const FORM_TEXT: Notation = {
  escapes: /%[\da-f]{2}|(%[\da-f]?$)|\+/giu,
  meaningOf: (escape) => (escape === "+" ? " " : decoded(escape)),
};
const JSON_BYTES: Notation = {
  escapes: JSON_STRING.escapes,
  meaningOf: (escape) => toBytes(JSON_STRING.meaningOf(escape)),
};

/**
 * Programs disagree about the characters that they escape in a URL or in JSON. So the values are
 * searched in what these mean, too.
 */
const readingsOf = (printed: string, final: boolean): ReadonlyArray<Reading> => [
  { text: printed, startOf: (index) => index },
  ...(printed.includes("%") ? [readAs(URL_TEXT, printed, !final)] : []),
  ...(printed.includes("+") ? [readAs(FORM_TEXT, printed, !final)] : []),
  ...(printed.includes("\\") ? [readAs(JSON_BYTES, printed, !final)] : []),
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
      .filter(isLong)
      .flatMap(forms)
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
