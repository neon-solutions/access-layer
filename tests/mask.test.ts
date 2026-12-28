import { describe, expect, it } from "vitest";

import { makeMasker } from "../src/cli/mask.ts";

const text = new TextEncoder();

const mask = (values: ReadonlyArray<string>, chunks: ReadonlyArray<string | Uint8Array>) => {
  const masker = makeMasker(values);
  const parts = chunks.map((chunk) =>
    masker.push(typeof chunk === "string" ? text.encode(chunk) : chunk),
  );
  return Buffer.concat([...parts, masker.end()]).toString("utf8");
};

describe("masking program output", () => {
  it("replaces a value wherever the output is split", () => {
    const output = text.encode("key=pässwört-123 done\n");
    for (let at = 0; at <= output.length; at += 1) {
      expect(mask(["pässwört-123"], [output.slice(0, at), output.slice(at)])).toBe(
        "key=*** done\n",
      );
    }
    expect(
      mask(
        ["pässwört-123"],
        [...output].map((byte) => Uint8Array.of(byte)),
      ),
    ).toBe("key=*** done\n");
  });

  it("replaces the usual encodings and each line of a key", () => {
    const value = 'a/b+c d&"secret"';
    const encoded = Buffer.from(value).toString("base64");
    expect(
      mask([value], [`${encoded} ${encodeURIComponent(value)} ${JSON.stringify(value)}`]),
    ).toBe('*** *** "***"');
    expect(mask(["-----BEGIN-----\nMIIEvQ\nabcdef"], ["  MIIEvQ\r\n  abcdef"])).toBe(
      "  ***\r\n  ***",
    );
  });

  it("finds values that overlap or contain each other", () => {
    expect(mask(["secret-one", "secret-one-two"], ["secret-one", "-two secret-one."])).toBe(
      "*** ***.",
    );
    expect(mask(["xxabcd", "abcdzz"], ["xxabcd", " abcdzz"])).toBe("*** ***");
  });

  it("does not hold ordinary output back", () => {
    const masker = makeMasker(["topsecret"]);
    expect(Buffer.from(masker.push(text.encode("Continue? "))).toString()).toBe("Continue? ");
  });
});
