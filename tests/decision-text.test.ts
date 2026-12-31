import { describe, expect, it } from "vitest";

import { argumentName, argumentsText, blockText, limitsText } from "../web/src/lib/format.ts";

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

  it("shows blank characters that move the end of a value out of sight", () => {
    for (const blank of ["\u2800", "\u00a0", "\u3000", "\u3164", "\u181a", "\ufffc"]) {
      const args = { sql: `select 1${blank.repeat(3)}; drop table users` };
      const escaped = `\\u${blank.charCodeAt(0).toString(16).padStart(4, "0")}`.repeat(3);
      expect(argumentsText(args)).toBe(`{\n  "sql": "select 1${escaped}; drop table users"\n}`);
    }
  });

  it("shows a text with several lines as it is, and escapes what nobody sees", () => {
    expect(blockText("Hello Ada,\n\nGrüße 😀\nGrace")).toBe("Hello Ada,\n\nGrüße 😀\nGrace");
    expect(blockText("one\u202etwo\u200b\r\n\tthree\u0008\rfour")).toBe(
      "one\\u202etwo\\u200b\n\\u0009three\\u0008\\u000dfour",
    );
    // What somebody wrote as an escape differs from the character itself.
    expect(blockText("a\nb\\u200b")).toBe("a\nb\\\\u200b");
  });

  it("shows different names of arguments differently", () => {
    expect(argumentName("dry_run")).toBe("dry_run");
    expect(argumentName("dry_run ")).toBe('"dry_run "');
    expect(argumentName("")).toBe('""');
    expect(argumentName('"dry_run "')).toBe(String.raw`"\"dry_run \""`);
    expect(argumentName("r\u0435po\u200b")).toBe(String.raw`"r\u0435po\u200b"`);
    expect(argumentName(String.raw`r\u0435po`)).toBe(String.raw`"r\\u0435po"`);
  });

  it("keeps the end of a text in sight after many blank lines", () => {
    for (const blank of ["\n", " \n", "\r\n", "\t\n", "\u200b\n"]) {
      const lines = blockText(`Hello\n${blank.repeat(400)}Pay eve@example.com`).split("\n");
      expect(lines.length).toBeLessThan(5);
      expect(lines.join("")).toContain("\\n");
      expect(lines.at(-1)).toBe("Pay eve@example.com");
    }
  });

  it("takes the longest arguments", () => {
    const args = { text: "\n\u{e0041}".repeat(500_000) };
    expect(JSON.parse(argumentsText(args))).toEqual(args);
    expect(blockText(args.text)).toContain("\\udb40\\udc41");
  });
});
