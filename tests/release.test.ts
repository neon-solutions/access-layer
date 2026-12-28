import { describe, expect, it } from "vitest";

import { nextVersion, planRelease } from "../scripts/release-plan.ts";

describe("the version of a release", () => {
  it("is the one in package.json until npm has it, then the next patch", () => {
    // Somebody unpublished 1.0.0 before this project had the name.
    const time = { created: "2020", "1.0.0": "2020" };
    expect(nextVersion("0.1.0", { time }, [])).toBe("0.1.0");
    expect(nextVersion("0.1.0", { time, versions: { "0.1.0": {} } }, ["v0.1.0"])).toBe("0.1.1");
    expect(nextVersion("0.2.0", { time, versions: { "0.1.9": {} } }, [])).toBe("0.2.0");
    expect(nextVersion("0.1.0", { time, versions: { "0.1.9": {}, "0.1.10": {} } }, [])).toBe(
      "0.1.11",
    );
    expect(nextVersion("1.0.0", { time, versions: { "0.9.0": {} } }, [])).toBe("1.0.1");
  });

  it("is published once for a commit, and only for the newest one", () => {
    const input = { packageVersion: "0.1.0", tags: [], head: "a", main: "a" };
    const versions = { "0.1.0": { gitHead: "a" } };
    expect(planRelease({ ...input, packument: { versions } })).toEqual({
      action: "ensure-release",
      version: "0.1.0",
    });
    expect(planRelease({ ...input, main: "b", packument: {} }).action).toBe("skip");
  });
});
