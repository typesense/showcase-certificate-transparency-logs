import assert from "node:assert/strict";
import { test } from "node:test";
import type { Brand } from "../src/config.ts";
import { Matcher, searchesForTerm, type MatcherClient } from "../src/matcher.ts";
import { normalizeHostname } from "../src/normalize.ts";
import type { AlertDocument, ImportResult, SearchResponse } from "../src/typesense.ts";

const paypal: Brand = { name: "PayPal", terms: ["paypal"], ownedDomains: ["paypal.com", "paypal.me"] };

test("searchesForTerm builds a typo search and an infix search", () => {
  const [typo, infix] = searchesForTerm(paypal, "paypal", 100);
  assert.equal(typo?.filter_by, "indexed_at:>=100 && icann_domain:!=[`paypal.com`,`paypal.me`]");
  assert.equal(typo?.num_typos, 1);
  assert.equal(typo?.prefix, true);
  assert.equal(typo?.exhaustive_search, true);
  assert.equal(infix?.infix, "always");
  assert.equal(infix?.num_typos, 0);
});

function fakeClient(hosts: string[]) {
  const stored = new Set<string>();
  const client: MatcherClient = {
    async search<T>(): Promise<SearchResponse<T>> {
      const hits = hosts.map((h) => {
        const n = normalizeHostname(h)!;
        const document = {
          hostname: n.hostname,
          skeleton: n.skeleton,
          registered_domain: n.registeredDomain,
          public_suffix: n.publicSuffix,
          issuer: "CA",
          seen_at: 1,
        };
        return { document: document as T };
      });
      return { found: hits.length, hits };
    },
    async import(_collection: string, _action: string, docs: string[]): Promise<ImportResult[]> {
      return docs.map((d) => {
        const alert = JSON.parse(d) as AlertDocument;
        if (stored.has(alert.id)) return { success: false, code: 409, error: "already exists" };
        stored.add(alert.id);
        return { success: true };
      });
    },
  };
  return client;
}

test("a run stores each alert once and never re-alerts", async () => {
  const alerted: AlertDocument[] = [];
  const matcher = new Matcher({
    client: fakeClient(["paypa1-login.com", "example.com", "www.paypal.com"]),
    brands: [paypal],
    initialLookbackSeconds: 3600,
    onAlert: (a) => alerted.push(a),
    log: () => {},
  });
  const fresh = await matcher.run();
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0]?.hostname, "paypa1-login.com");
  assert.equal(fresh[0]?.match_type, "homoglyph");
  assert.equal(fresh[0]?.severity, "high");
  const again = await matcher.run();
  assert.equal(again.length, 0);
  assert.equal(alerted.length, 1);
});
