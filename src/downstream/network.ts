import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { Agent, buildConnector, fetch as undiciFetch } from "undici";

const internal = { ipv4: new BlockList(), ipv6: new BlockList() };
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  internal.ipv4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // Public addresses are in 2000::/3. Everything else is internal or carries an IPv4 address.
  ["::", 3],
  ["4000::", 2],
  ["8000::", 1],
  // Teredo and 6to4 carry one as well.
  ["2001::", 32],
  ["2002::", 16],
] as const) {
  internal.ipv6.addSubnet(network, prefix, "ipv6");
}

/** Names are not internal here, because the lookup checks the addresses behind them. */
export const isInternalAddress = (address: string) => {
  const type = isIP(address) === 6 ? "ipv6" : "ipv4";
  return internal[type].check(address, type);
};

const refusal = (host: string) =>
  new Error(
    `${host} is an internal address. Set ACCESS_LAYER_ALLOW_PRIVATE_NETWORK=true to allow servers on your own network.`,
  );

/** Checks every address at the moment of connecting, so a DNS answer can't change in between. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const blocked = addresses.find(({ address }) => isInternalAddress(address));
    if (blocked) return callback(refusal(hostname), "");
    if (options.all) return callback(null, addresses);
    const [first] = addresses;
    if (!first) return callback(new Error(`${hostname} has no address`), "");
    callback(null, first.address, first.family);
  });
};

export interface NetworkOptions {
  readonly allowPrivateNetwork: boolean;
}

/**
 * The `fetch` for every request that access-layer makes on behalf of a user. It connects only to
 * public addresses over HTTPS, and it never follows a redirect, because that could send an API key
 * to another host.
 */
export const guardedFetch = ({ allowPrivateNetwork }: NetworkOptions) => {
  const connect = buildConnector(
    allowPrivateNetwork ? { timeout: 10_000 } : { timeout: 10_000, lookup: publicLookup },
  );
  const dispatcher = new Agent({
    connect: (options, callback) => {
      const host = options.hostname.replace(/^\[|\]$/gu, "");
      if (!allowPrivateNetwork && isInternalAddress(host)) return callback(refusal(host), null);
      connect(options, callback);
    },
  });
  const send: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!allowPrivateNetwork && new URL(request.url).protocol !== "https:") {
      throw new Error(
        "Only https:// servers are allowed. Set ACCESS_LAYER_ALLOW_PRIVATE_NETWORK=true for a server on your own network.",
      );
    }
    const response = await undiciFetch(request.url, {
      method: request.method,
      headers: [...request.headers],
      body: request.body === null ? null : await request.arrayBuffer(),
      signal: request.signal,
      redirect: "manual",
      dispatcher,
    }).catch((error: unknown) => {
      // undici says "fetch failed" and keeps the reason, such as a refused address, in the cause.
      throw error instanceof TypeError && error.cause instanceof Error ? error.cause : error;
    });
    const reader = response.body?.getReader();
    const body = reader
      ? new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel: (reason) => reader.cancel(reason),
        })
      : null;
    // A native Response, so callers can clone and transfer it.
    return new Response(response.status === 204 || response.status === 304 ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  };
  return { fetch: send, close: () => dispatcher.close() };
};
