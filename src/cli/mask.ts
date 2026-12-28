import { Stream } from "effect";

/** Shorter values appear in ordinary output, so hiding them would garble it. */
const MIN_LENGTH = 6;

const escapeRegExp = (value: string) => value.replaceAll(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);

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
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
    // Programs print keys and certificates line by line.
    ...value.split(/\r?\n/u).map((line) => line.trim()),
  ];
};

export interface Masker {
  readonly push: (chunk: Uint8Array) => Uint8Array;
  readonly end: () => Uint8Array;
}

/**
 * Replaces the values in a stream of bytes. A chunk that ends with the start of a value is held
 * back until the next one shows whether it is that value.
 */
export const makeMasker = (values: ReadonlyArray<string>): Masker => {
  const needles = [...new Set(values.flatMap(forms))]
    .filter((form) => form.length >= MIN_LENGTH)
    .map(toBytes)
    .toSorted((a, b) => b.length - a.length);
  const pattern = new RegExp(needles.map(escapeRegExp).join("|"), "gu");
  const longest = needles[0]?.length ?? 0;
  let rest = "";

  /** Where an unfinished value starts at the end of `text`. */
  const heldFrom = (text: string, from: number) => {
    for (let at = Math.max(from, text.length - longest + 1); at < text.length; at += 1) {
      const tail = text.slice(at);
      if (needles.some((needle) => needle.length > tail.length && needle.startsWith(tail))) {
        return at;
      }
    }
    return text.length;
  };

  const mask = (text: string, final: boolean) => {
    if (needles.length === 0) return text;
    let output = "";
    let at = 0;
    while (true) {
      const held = final ? text.length : heldFrom(text, at);
      pattern.lastIndex = at;
      const match = pattern.exec(text);
      if (!match || match.index >= held) {
        rest = text.slice(held);
        return output + text.slice(at, held);
      }
      output += `${text.slice(at, match.index)}***`;
      at = match.index + match[0].length;
    }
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
