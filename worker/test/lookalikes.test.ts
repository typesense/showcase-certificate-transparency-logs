import assert from "node:assert/strict";
import { test } from "node:test";
import type { Client } from "typesense";
import { findLookalikes } from "../src/lookalikes.ts";
import { normalizeHostname } from "../src/normalize.ts";
import type { HostDocument } from "../src/typesense.ts";

function doc(hostname: string, seenAt: number): HostDocument {
  const host = normalizeHostname(hostname)!;
  return {
    id: hostname,
    hostname: host.hostname,
    words: host.hostname,
    skeleton: host.skeleton,
    registered_domain: host.registeredDomain,
    public_suffix: host.publicSuffix,
    icann_domain: host.icannDomain,
    wildcard: host.wildcard,
    issuer: "",
    ct_log: "Test log",
    seen_at: seenAt,
    indexed_at: seenAt,
  };
}

function clientReturning(hosts: HostDocument[]): Client {
  return {
    collections: () => ({
      documents: () => ({
        search: async () => ({ found: hosts.length, search_time_ms: 1, hits: hosts.map((document) => ({ document })) }),
      }),
    }),
  } as unknown as Client;
}

test("search results put exact words first, then look-alikes, longer words and typos, newest first within each", async () => {
  const hosts = [
    doc("paypak.example.com", 9),
    doc("paypal.secure-login.xyz", 8),
    doc("paypak.com", 7),
    doc("paypal-login.com", 6),
    doc("securepaypal.net", 10),
    doc("paypa1.com", 1),
    doc("xn--pypal-4ve.com", 2),
  ];
  const { results } = await findLookalikes(clientReturning(hosts), [], "paypal");
  assert.deepEqual(
    results.map((r) => [r.host.hostname, r.match.matchType, r.match.severity]),
    [
      ["paypal-login.com", "exact", "high"],
      ["paypal.secure-login.xyz", "exact", "medium"],
      ["xn--pypal-4ve.com", "homoglyph", "high"],
      ["paypa1.com", "homoglyph", "high"],
      ["securepaypal.net", "embedded", "high"],
      ["paypak.com", "typo", "medium"],
      ["paypak.example.com", "typo", "low"],
    ],
  );
});
