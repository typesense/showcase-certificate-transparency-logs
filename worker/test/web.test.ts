import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Client } from "typesense";
import type { HostDocument } from "../src/typesense.ts";
import { startWebServer, stopWebServer } from "../src/web/server.ts";
import { hostnameSegments, searchResultView } from "../src/web/views.ts";

const CYRILLIC_PAYPAL = "p\u0430ypal.com";

test("hostnameSegments marks the matched word and keeps separators", () => {
  assert.deepEqual(hostnameSegments("secure-paypal.example.com", "paypal"), [
    { text: "secure-" },
    { text: "paypal", hit: true },
    { text: ".example.com" },
  ]);
});

test("hostnameSegments matches words through their skeleton", () => {
  assert.deepEqual(hostnameSegments("paypa1-verify.com", "paypal"), [
    { text: "paypa1", hit: true },
    { text: "-verify.com" },
  ]);
  assert.deepEqual(hostnameSegments(CYRILLIC_PAYPAL, "paypal"), [{ text: "p\u0430ypal", hit: true }, { text: ".com" }]);
  assert.deepEqual(hostnameSegments("unrelated.org", "paypal"), [{ text: "unrelated.org" }]);
});

test("searchResultView shows IDN hostnames in Unicode and keeps the real name", () => {
  const view = searchResultView({
    host: {
      id: "1",
      hostname: "xn--pypal-4ve.com",
      hostname_unicode: CYRILLIC_PAYPAL,
      skeleton: "paypal.com",
      registered_domain: "xn--pypal-4ve.com",
      public_suffix: "com",
      icann_domain: "xn--pypal-4ve.com",
      wildcard: false,
      issuer: "",
      ct_log: "Test log",
      seen_at: 1,
      indexed_at: 2,
    },
    match: { matchType: "homoglyph", severity: "high", matchedToken: "paypal" },
  });
  assert.equal(view.display, CYRILLIC_PAYPAL);
  assert.equal(view.punycode, "xn--pypal-4ve.com");
  assert.equal(view.segments[0]?.hit, true);
});

const host: HostDocument = {
  id: "h1",
  hostname: "paypa1-login.example.com",
  skeleton: "paypal-logln.example.com",
  registered_domain: "example.com",
  public_suffix: "com",
  icann_domain: "example.com",
  wildcard: false,
  issuer: "",
  ct_log: "Test log",
  seen_at: 1,
  indexed_at: 2,
};

const searches: Array<Record<string, unknown>> = [];
const fakeClient = {
  collections: () => ({
    documents: () => ({
      search: async (params: Record<string, unknown>) => {
        searches.push(params);
        return {
          found: 1,
          search_time_ms: 3,
          hits: params["per_page"] === 0 ? [] : [{ document: host }],
          facet_counts: String(params["facet_by"] ?? "")
            .split(",")
            .filter(Boolean)
            .map((field) => ({ field_name: field, counts: [{ value: field === "public_suffix" ? "com" : "false", count: 1 }] })),
        };
      },
    }),
  }),
} as unknown as Client;

const config = { retentionHours: 1 };

let server: Server;
let base: string;

before(async () => {
  server = await startWebServer({ client: fakeClient, config, host: "127.0.0.1", port: 0, log: () => {} });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => stopWebServer(server));

test("serves the page with a strict content security policy", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.match(await res.text(), /<script type="module" src="\/app.js">/);
});

test("unknown paths are 404 and writes are refused", async () => {
  assert.equal((await fetch(`${base}/../package.json`)).status, 404);
  assert.equal((await fetch(`${base}/api/alerts`)).status, 404);
  assert.equal((await fetch(`${base}/api/search?term=paypal`, { method: "POST" })).status, 405);
});

test("rejects requests for other Host names (DNS rebinding)", async () => {
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve, reject) => {
    request(`${base}/api/live`, { headers: { host: "evil.example:80" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
  assert.equal(status, 403);
});

test("/api/search explains matches without brands or risk ratings", async () => {
  const res = await fetch(`${base}/api/search?term=paypal`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: Array<Record<string, unknown>> };
  const result = body.results[0]!;
  assert.equal(result["match_type"], "homoglyph");
  assert.deepEqual(result["segments"], [{ text: "paypa1", hit: true }, { text: "-login.example.com" }]);
  assert.equal("severity" in result, false);
  assert.equal("brand" in result, false);
});

test("/api/search asks Typesense for one page of results and reports its total", async () => {
  searches.length = 0;
  const res = await fetch(`${base}/api/search?term=paypal`);
  const body = (await res.json()) as { found: number };
  assert.equal(searches.length, 3);
  assert.equal(searches[0]?.["filter_by"], "words:! paypal");
  for (const params of searches) {
    assert.equal(params["per_page"], 30);
    assert.equal(params["highlight_fields"], "none");
  }
  assert.equal(body.found, 1);
});

test("/api/recent returns the newest names with disjunctive facets", async () => {
  searches.length = 0;
  const res = await fetch(`${base}/api/recent?suffix=com&limit=5`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { names: Array<{ display: string }>; facets: Record<string, unknown[]> };
  assert.equal(body.names[0]?.display, "paypa1-login.example.com");
  assert.equal(searches.length, 2);
  assert.match(String(searches[0]?.["filter_by"]), /^indexed_at:>=\d+ && public_suffix:=`com`$/);
  assert.match(String(searches[1]?.["filter_by"]), /^indexed_at:>=\d+$/);
  assert.equal(searches[1]?.["facet_by"], "public_suffix");
  assert.ok(body.facets["public_suffix"] && body.facets["wildcard"]);
});

test("bad parameters get a 400 with a reason", async () => {
  const limit = await fetch(`${base}/api/recent?limit=9999`);
  assert.equal(limit.status, 400);
  const term = await fetch(`${base}/api/search?term=a`);
  assert.equal(term.status, 400);
  assert.match(((await term.json()) as { error: string }).error, /term must be/);
});

test("/api/live reports the pipeline from ct_stats and the number of names", async () => {
  const res = await fetch(`${base}/api/live`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { hosts: number; retentionHours: number };
  assert.equal(body.hosts, 1);
  assert.equal(body.retentionHours, 1);
  assert.equal((await fetch(`${base}/api/events`)).status, 404);
});
