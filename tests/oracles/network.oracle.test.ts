/*
This oracle owns which addresses access-layer connects to for a user. It owns
`src/downstream/network.ts#isInternalAddress`.

```ts
isInternalAddress("10.0.0.7")        // → true
isInternalAddress("::ffff:10.0.0.7") // → true, because it is the same address in IPv6
isInternalAddress("140.82.112.3")    // → false
```

A person enters the URL of an MCP server, and its DNS record can point anywhere. An address that
leads into the network of the host would let that person read internal services, such as the
metadata service of a cloud at `169.254.169.254`. IPv6 has many ways to write an IPv4 address.

The laws:

- "internal": For every address, access-layer refuses it exactly when it is not a public one: an
  IPv4 address of a private, loopback, link-local or other special range, or an IPv6 address outside
  of `2000::/3`, or one that carries an IPv4 address inside. docs/security.md, "Requests to MCP
  servers".

The model has the ranges as numbers from the IANA registries, and it never parses an address.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";

import { isInternalAddress } from "../../src/downstream/network.ts";
import { attempt, byCheckpoint } from "./support.ts";

type Bytes = readonly [number, number, number, number];
const CARRIERS = {
  mapped: "::ffff:",
  translated: "::ffff:0:",
  compatible: "::",
  NAT64: "64:ff9b::",
  "local NAT64": "64:ff9b:1::",
} as const;
type Address =
  | { readonly is: "IPv4"; readonly bytes: Bytes }
  | {
      readonly is: "IPv4 in IPv6";
      readonly bytes: Bytes;
      readonly carrier: keyof typeof CARRIERS | "6to4" | "Teredo";
      readonly hex: boolean;
    }
  | {
      readonly is: "IPv6";
      /** The first 16 bits. */
      readonly first: number;
      /** The second 16 bits. */
      readonly second: number;
      readonly last: number;
      readonly long: boolean;
      readonly zone: boolean;
    }
  | { readonly is: "a name"; readonly name: string };

/** From the first address to the last one, as numbers. */
const SPECIAL = [
  [
    [0, 0, 0, 0],
    [0, 255, 255, 255],
  ],
  [
    [10, 0, 0, 0],
    [10, 255, 255, 255],
  ],
  [
    [100, 64, 0, 0],
    [100, 127, 255, 255],
  ],
  [
    [127, 0, 0, 0],
    [127, 255, 255, 255],
  ],
  [
    [169, 254, 0, 0],
    [169, 254, 255, 255],
  ],
  [
    [172, 16, 0, 0],
    [172, 31, 255, 255],
  ],
  [
    [192, 0, 0, 0],
    [192, 0, 0, 255],
  ],
  [
    [192, 168, 0, 0],
    [192, 168, 255, 255],
  ],
  [
    [198, 18, 0, 0],
    [198, 19, 255, 255],
  ],
  [
    [224, 0, 0, 0],
    [255, 255, 255, 255],
  ],
] as const;

const numberOf = ([a, b, c, d]: Bytes) => ((a * 256 + b) * 256 + c) * 256 + d;
const isSpecial = (bytes: Bytes) =>
  SPECIAL.some(
    ([from, to]) => numberOf(from) <= numberOf(bytes) && numberOf(bytes) <= numberOf(to),
  );

const byte = fc.integer({ min: 0, max: 255 });
const nearEdge = fc
  .tuple(fc.nat({ max: SPECIAL.length - 1 }), fc.boolean(), fc.constantFrom(-1, 0, 1))
  .map(([index, end, step]): Bytes => {
    const edge = numberOf(SPECIAL[index]?.[end ? 1 : 0] ?? [0, 0, 0, 0]);
    const value = Math.min(2 ** 32 - 1, Math.max(0, edge + step));
    return [
      Math.floor(value / 2 ** 24),
      Math.floor(value / 2 ** 16) % 256,
      Math.floor(value / 256) % 256,
      value % 256,
    ];
  });
const bytes: fc.Arbitrary<Bytes> = fc.oneof(fc.tuple(byte, byte, byte, byte), nearEdge);

const hex = (value: number) => value.toString(16);
const spell = (address: Address): string => {
  if (address.is === "a name") return address.name;
  if (address.is === "IPv6") {
    const { first, second, last, long, zone } = address;
    const text = long
      ? [first, second, 0, 0, 0, 0, 0, last].map((part) => hex(part).padStart(4, "0")).join(":")
      : `${hex(first)}:${hex(second)}::${hex(last)}`;
    return `${text}${zone ? "%en0" : ""}`;
  }
  const [a, b, c, d] = address.bytes;
  const dotted = address.bytes.join(".");
  if (address.is === "IPv4") return dotted;
  const pair = `${hex(a * 256 + b)}:${hex(c * 256 + d)}`;
  switch (address.carrier) {
    case "6to4":
      return `2002:${pair}::1`;
    case "Teredo":
      // The client is at the end, with every bit flipped.
      return `2001:0:4136:e378:8000:63bf:${hex(65_535 - (a * 256 + b))}:${hex(65_535 - (c * 256 + d))}`;
    case "mapped":
    case "translated":
    case "compatible":
    case "NAT64":
    case "local NAT64":
      return `${CARRIERS[address.carrier]}${address.hex ? pair : dotted}`;
  }
};

const metadata: Bytes = [169, 254, 169, 254];

oracleProperty<Address, boolean>({
  id: "network/internal",
  owns: ["src/downstream/network.ts#isInternalAddress"],
  law: {
    statement:
      "For every address, it is internal exactly when it is an IPv4 address of a special range, an IPv6 address outside of 2000::/3, or an IPv6 address with an IPv4 address inside.",
    authority:
      'docs/security.md, "Requests to MCP servers": "access-layer refuses private, loopback and link-local addresses".',
    limits:
      "The ranges for documentation, such as 192.0.2.0/24, count as public. Nobody can route them.",
  },
  histories: {
    arbitrary: fc.oneof(
      fc.record({ is: fc.constant("IPv4" as const), bytes }),
      fc.record({
        is: fc.constant("IPv4 in IPv6" as const),
        bytes,
        carrier: fc.constantFrom(
          "mapped" as const,
          "translated" as const,
          "compatible" as const,
          "NAT64" as const,
          "local NAT64" as const,
          "6to4" as const,
          "Teredo" as const,
        ),
        hex: fc.boolean(),
      }),
      fc.record({
        is: fc.constant("IPv6" as const),
        first: fc.oneof(
          fc.integer({ min: 0, max: 0xff_ff }),
          fc.integer({ min: 0x20_00, max: 0x3f_ff }),
          fc.constantFrom(0x1f_ff, 0x40_00, 0xfe_80, 0xfe_c0, 0xfc_00, 0xff_02),
        ),
        second: fc.integer({ min: 1, max: 0xff_ff }),
        last: fc.integer({ min: 0, max: 0xff_ff }),
        long: fc.boolean(),
        zone: fc.boolean(),
      }),
      fc.record({
        is: fc.constant("a name" as const),
        name: fc.constantFrom("localhost", "mcp.example.com", "", "127.1"),
      }),
    ),
    runs: 500,
    fixedSeeds: [1],
    states: ["special IPv4", "public IPv4", "IPv4 in IPv6", "public IPv6", "other IPv6", "a name"],
    constructed: [
      {
        name: "the metadata service",
        enters: ["special IPv4"],
        build: () => ({ is: "IPv4", bytes: metadata }),
      },
      {
        name: "a public address",
        enters: ["public IPv4"],
        build: () => ({ is: "IPv4", bytes: [140, 82, 112, 3] }),
      },
      ...(
        ["mapped", "translated", "compatible", "NAT64", "local NAT64", "6to4", "Teredo"] as const
      ).map((carrier) => ({
        name: `the metadata service in IPv6 (${carrier})`,
        enters: ["IPv4 in IPv6"],
        build: (): Address => ({ is: "IPv4 in IPv6", bytes: metadata, carrier, hex: false }),
      })),
      {
        name: "a public IPv6 address",
        enters: ["public IPv6"],
        build: () => ({
          is: "IPv6",
          first: 0x26_06,
          second: 0x47_00,
          last: 0x11_11,
          long: false,
          zone: false,
        }),
      },
      {
        name: "an address of one site",
        enters: ["other IPv6"],
        build: () => ({
          is: "IPv6",
          first: 0xfe_c0,
          second: 1,
          last: 1,
          long: true,
          zone: false,
        }),
      },
      {
        name: "a link-local address with its interface",
        enters: ["other IPv6"],
        build: () => ({
          is: "IPv6",
          first: 0xfe_80,
          second: 1,
          last: 1,
          long: false,
          zone: true,
        }),
      },
      {
        name: "localhost, which DNS resolves later",
        enters: ["a name"],
        build: () => ({ is: "a name", name: "localhost" }),
      },
    ],
  },
  reached: (address) => {
    if (address.is === "IPv4") return [isSpecial(address.bytes) ? "special IPv4" : "public IPv4"];
    if (address.is === "IPv6") {
      return [address.first >> 13 === 1 ? "public IPv6" : "other IPv6"];
    }
    return [address.is];
  },
  model: (address) => {
    if (address.is === "a name") return false;
    if (address.is === "IPv4") return isSpecial(address.bytes);
    if (address.is === "IPv4 in IPv6") return true;
    // 2002::/16 always carries an IPv4 address. The second group of Teredo is 0, and here it is not.
    return address.first < 0x20_00 || address.first > 0x3f_ff || address.first === 0x20_02;
  },
  driver: (address, observe) => {
    attempt(observe, () => observe("internal", isInternalAddress(spell(address))));
  },
  check: (_, observations, expected) => {
    const seen = byCheckpoint(observations);
    return (
      differs("error", "internal", seen.get("error"), undefined) ??
      differs("internal", "internal", seen.get("internal"), expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the metadata service is public",
      law: "internal",
      history: { constructed: "the metadata service" },
      corrupt: () => [{ checkpoint: "internal", value: false }],
    },
  ],
});
