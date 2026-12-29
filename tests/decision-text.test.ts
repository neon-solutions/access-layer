import { describe, expect, it } from "vitest";

import { argumentsText, limitsText } from "../web/src/lib/format.ts";

describe("the text that a person reads before a decision", () => {
  it("shows letters in a limit that look like others or are invisible", () => {
    const limits = { "repo\u200b": { not_in: ["\u0430cme/prod"] }, repo: { in: ["acme/web"] } };
    const text = limitsText(limits);
    expect(text).toBe(
      String.raw`{"repo\u200b":{"not_in":["\u0430cme/prod"]},"repo":{"in":["acme/web"]}}`,
    );
    expect(JSON.parse(text)).toEqual(limits);
  });

  it("shows them in the names of arguments, and keeps the text of the values readable", () => {
    const args = {
      "dry_run\u200b": true,
      "r\u0435po": "acme/web",
      title: 'Größe ändern 😀: "日本語"',
      nested: [{ body: "one\u202etwo\u034f\n\\", "k\u00fc": 1 }],
    };
    const text = argumentsText(args);
    expect(text).toBe(String.raw`{
  "dry_run\u200b": true,
  "r\u0435po": "acme/web",
  "title": "Größe ändern 😀: \"日本語\"",
  "nested": [
    {
      "body": "one\u202etwo\u034f\n\\",
      "k\u00fc": 1
    }
  ]
}`);
    expect(JSON.parse(text)).toEqual(args);
  });

  it("takes the longest arguments", () => {
    const args = { text: "\n\u{e0041}".repeat(500_000) };
    expect(JSON.parse(argumentsText(args))).toEqual(args);
  });
});
