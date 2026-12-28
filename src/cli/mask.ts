import { Stream } from "effect";

import { finderOf } from "../core/occurrences.ts";
import { inJson, SHORTEST_SECRET } from "../core/references.ts";

/** One byte per character, so that a value split across chunks still matches. */
const toBytes = (value: string) => Buffer.from(value, "utf8").toString("latin1");

/** Programs disagree about the characters that a URL can have as they are, and about spaces. */
const inUrls = (value: string) => {
  const component = encodeURIComponent(value);
  const strict = component.replaceAll(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const inForm = new URLSearchParams([["", value]]).toString().slice(1);
  return [component, strict, strict.replaceAll("%2F", "/"), inForm].flatMap((text) => [
    text.replaceAll("+", "%20"),
    text.replaceAll("%20", "+"),
  ]);
};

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
    ...inUrls(value),
    inJson(value),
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
  const find = finderOf(
    values
      .flatMap(forms)
      .filter((form) => form.length >= SHORTEST_SECRET)
      .map(toBytes),
  );
  let rest = "";
  /** How many characters of `rest` belong to a value that `***` stands for already. */
  let hidden = 0;
  let endsWithMask = false;

  const mask = (text: string, final: boolean) => {
    const { stretches, unfinished } = find(text);
    const held = final ? text.length : text.length - unfinished;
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
