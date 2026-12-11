import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeHostname, parseSearchTerm, skeletonize, wordSpans, wordsOf } from "../src/normalize.ts";

const CYRILLIC_PAYPAL = "p\u0430ypal.com";
const CYRILLIC_PAYPAL_PUNYCODE = "xn--pypal-4ve.com";

test("skeletonize maps digit substitutions to letters", () => {
  assert.equal(skeletonize("paypa1-account.com"), "paypal-account.com");
  assert.equal(skeletonize("m1cr0soft.net"), "mlcrosoft.net");
});

test("skeletonize decodes IDN and maps Cyrillic look-alikes", () => {
  assert.equal(new URL(`https://${CYRILLIC_PAYPAL}`).hostname, CYRILLIC_PAYPAL_PUNYCODE);
  assert.equal(skeletonize(CYRILLIC_PAYPAL_PUNYCODE), "paypal.com");
});

test("skeletonize treats i, l and 1 as the same letter", () => {
  assert.equal(skeletonize("netfl1x.net"), skeletonize("netflix.net"));
  assert.equal(skeletonize("paypa1.com"), skeletonize("paypai.com"));
});

test("skeletonize collapses multi-letter tricks before merging i into l", () => {
  assert.equal(skeletonize("rnicrosoft.com"), skeletonize("microsoft.com"));
  assert.equal(skeletonize("cisco.com"), "clsco.com");
});

test("normalizeHostname strips wildcards and finds the registered domain", () => {
  assert.deepEqual(normalizeHostname("*.Secure.PayPal-Login.co.uk."), {
    hostname: "secure.paypal-login.co.uk",
    skeleton: "secure.paypal-logln.co.uk",
    registeredDomain: "paypal-login.co.uk",
    publicSuffix: "co.uk",
    icannDomain: "paypal-login.co.uk",
    wildcard: true,
  });
});

test("normalizeHostname treats hosting-platform subdomains as registered domains", () => {
  const host = normalizeHostname("login.netflix-83c.pages.dev");
  assert.equal(host?.registeredDomain, "netflix-83c.pages.dev");
  assert.equal(host?.publicSuffix, "pages.dev");
  assert.equal(host?.icannDomain, "pages.dev");
  assert.equal(normalizeHostname("a.b.s3.amazonaws.com")?.icannDomain, "amazonaws.com");
});

test("normalizeHostname keeps the Unicode form of IDN hostnames only", () => {
  assert.equal(normalizeHostname(CYRILLIC_PAYPAL_PUNYCODE)?.unicode, CYRILLIC_PAYPAL);
  assert.equal(normalizeHostname("example.com")?.unicode, undefined);
});

test("normalizeHostname rejects IPs, non-public names and malformed names", () => {
  for (const raw of ["192.168.1.1", "localhost", "printer.internal", "", "com", "co.uk", "bad name.com", "::1", "a..b.com"]) {
    assert.equal(normalizeHostname(raw), null, raw);
  }
});

test("wordsOf splits on dots, hyphens, underscores and anything else that isn't a letter or digit", () => {
  assert.deepEqual(wordsOf("a.paypal-secure_login.com"), ["a", "paypal", "secure", "login", "com"]);
  assert.deepEqual(wordsOf("pizza  hut!"), ["pizza", "hut"]);
  assert.deepEqual(wordsOf("polizei-münchen.de"), ["polizei", "münchen", "de"]);
  assert.deepEqual(wordSpans("a1.typesense.net")[1], { word: "typesense", start: 3, end: 12 });
});

test("parseSearchTerm turns what people paste into the words of a name", () => {
  const cases: Array<[string, string, string[]]> = [
    ["typesense.net", "typesense.net", ["typesense", "net"]],
    ["  TypeSense.NET. ", "typesense.net", ["typesense", "net"]],
    ["*.typesense.net", "typesense.net", ["typesense", "net"]],
    ["https://cloud.typesense.org/clusters?id=1#top", "cloud.typesense.org", ["cloud", "typesense", "org"]],
    ["typesense.net:443", "typesense.net", ["typesense", "net"]],
    ["xn--mnchen-3ya.de", "münchen.de", ["münchen", "de"]],
    ["pizza hut", "pizza hut", ["pizza", "hut"]],
    ["-test-", "test", ["test"]],
    ["_dmarc", "dmarc", ["dmarc"]],
    ["...", "", []],
  ];
  for (const [raw, text, words] of cases) assert.deepEqual(parseSearchTerm(raw), { text, words }, raw);
});
