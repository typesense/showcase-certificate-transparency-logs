import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMatch, editDistance } from "../src/classify.ts";
import type { Brand } from "../src/config.ts";
import { normalizeHostname } from "../src/normalize.ts";

const paypal: Brand = { name: "PayPal", terms: ["paypal"], ownedDomains: ["paypal.com"] };
const amazon: Brand = {
  name: "Amazon",
  terms: ["amazon"],
  ownedDomains: ["amazon.com"],
  ignoreTokens: ["amazonas", "amazonia"],
};
const outlook: Brand = { name: "Outlook", terms: ["outlook"], ownedDomains: ["outlook.com"] };
const metamask: Brand = { name: "MetaMask", terms: ["metamask"], ownedDomains: ["metamask.io"] };
const microsoft: Brand = { name: "Microsoft", terms: ["microsoft"], ownedDomains: ["microsoft.com"] };

function classify(brand: Brand, hostname: string) {
  const host = normalizeHostname(hostname);
  assert.ok(host, `${hostname} should normalize`);
  return classifyMatch(brand, brand.terms[0]!, {
    hostname: host.hostname,
    skeleton: host.skeleton,
    registered_domain: host.registeredDomain,
    public_suffix: host.publicSuffix,
  });
}

test("editDistance counts adjacent transpositions as one edit", () => {
  assert.equal(editDistance("paypal", "paypla"), 1);
  assert.equal(editDistance("paypal", "paypall"), 1);
  assert.equal(editDistance("microsoft", "micrsooft"), 1);
  assert.equal(editDistance("microsoft", "mikrosofd"), 2);
});

test("owned domains never alert", () => {
  assert.equal(classify(paypal, "www.paypal.com"), null);
});

test("brand as a whole word is exact: high in the registrant's label, medium in a subdomain", () => {
  assert.deepEqual(classify(paypal, "www.paypal-login.com"), {
    matchType: "exact",
    severity: "high",
    matchedToken: "paypal",
    from: 1,
    to: 1,
  });
  assert.equal(classify(paypal, "paypal.secure-login.xyz")?.severity, "medium");
  assert.equal(classify({ name: "Outlook", terms: ["outlook"], ownedDomains: [] }, "outlook.cumus.nl")?.severity, "medium");
});

test("hosting platforms: the customer's subdomain counts as the registrant's label", () => {
  assert.equal(classify(paypal, "paypal-83c.pages.dev")?.severity, "high");
  assert.equal(classify(paypal, "paypal.foo.workers.dev")?.severity, "medium");
});

test("owned domains match on suffix, including private-suffix hosts", () => {
  const aws: Brand = { name: "Amazon", terms: ["amazon"], ownedDomains: ["amazonaws.com"] };
  assert.equal(classify(aws, "amazon-assets.s3.amazonaws.com"), null);
});

test("digit and IDN lookalikes are homoglyphs", () => {
  assert.equal(classify(paypal, "paypa1.com")?.matchType, "homoglyph");
  assert.equal(
    classifyMatch({ name: "Netflix", terms: ["netflix"], ownedDomains: [] }, "netflix", {
      hostname: "netfl1x.net",
      skeleton: normalizeHostname("netfl1x.net")!.skeleton,
      registered_domain: "netfl1x.net",
      public_suffix: "net",
    })?.matchType,
    "homoglyph",
  );
  assert.equal(classify(paypal, new URL("https://p\u0430ypal.com").hostname)?.matchType, "homoglyph");
});

test("brand glued to other text is embedded; high when it's the registered domain", () => {
  assert.deepEqual(classify(paypal, "securepaypal.net"), {
    matchType: "embedded",
    severity: "high",
    matchedToken: "securepaypal",
    from: 0,
    to: 0,
  });
  assert.equal(classify(paypal, "securepaypal.example.org")?.severity, "medium");
});

test("typos within the budget match, and never rank high", () => {
  assert.deepEqual(classify(paypal, "paypak.com"), {
    matchType: "typo",
    severity: "medium",
    matchedToken: "paypak",
    from: 0,
    to: 0,
  });
  assert.equal(classify(paypal, "login.paypla.example.org")?.severity, "low");
  assert.equal(classify(microsoft, "mikrosofd-support.example.org")?.severity, "low");
});

test("terms shorter than 9 characters only allow one typo", () => {
  assert.equal(classify(outlook, "outdoorfires.com.au"), null);
  assert.equal(classify(metamask, "betamarketing.de"), null);
  assert.equal(classify(metamask, "metamaru.co.kr"), null);
  assert.equal(classify(outlook, "ravpn.outlookk.de")?.matchType, "embedded");
});

test("typos beyond the budget do not match", () => {
  assert.equal(classify(paypal, "pyapla.com"), null);
});

test("ignored words suppress any token containing them", () => {
  assert.equal(classify(amazon, "amazonas-tours.com"), null);
  assert.equal(classify(amazon, "globoamazonia.ph"), null);
  assert.equal(classify(amazon, "amazonia.amazon-refund.shop")?.matchType, "exact");
});

const anyName = (term: string): Brand => ({ name: term, terms: [term], ownedDomains: [] });

function classifyTerm(term: string, hostname: string) {
  const host = normalizeHostname(hostname)!;
  return classifyMatch(anyName(term), term, {
    hostname: host.hostname,
    skeleton: host.skeleton,
    registered_domain: host.registeredDomain,
    public_suffix: host.publicSuffix,
  });
}

test("a domain matches the run of words it spells, whatever separates them", () => {
  assert.deepEqual(classifyTerm("typesense.net", "pomxtz1u60.a2.typesense.net"), {
    matchType: "exact",
    severity: "high",
    matchedToken: "typesense.net",
    from: 2,
    to: 3,
  });
  assert.equal(classifyTerm("typesense net", "dze4wlf4tn.a1.typesense.net")?.matchType, "exact");
  assert.equal(classifyTerm("a1.typesense.net", "dze4wlf4tn.a1.typesense.net")?.matchedToken, "a1.typesense.net");
  assert.equal(classifyTerm("typesense.net", "typesense.network.example.com")?.matchType, "embedded");
  assert.equal(classifyTerm("typesense.net", "net.typesense.example.com"), null);
});

test("words match with or without the separators between them", () => {
  assert.equal(classifyTerm("pizza hut", "www.pizzahut.my")?.matchType, "exact");
  assert.equal(classifyTerm("pizzahut", "order.pizza-hut.example.com")?.matchedToken, "pizza-hut");
  assert.equal(classifyTerm("retrocafe", "t06.retro-cafe.ru")?.matchType, "exact");
});

test("a term still being typed matches the start of its last word", () => {
  const match = classifyTerm("typesense.ne", "dze4wlf4tn.a1.typesense.net");
  assert.equal(match?.matchType, "embedded");
  assert.equal(match?.matchedToken, "typesense.net");
});

test("IDN names match their Unicode spelling exactly, and plain spellings as look-alikes", () => {
  assert.equal(classifyTerm("münchen", "xn--polizei-mnchen-osb.de")?.matchType, "exact");
  assert.equal(classifyTerm("münchen", "xn--computerservicemnchen-oic.de")?.matchType, "embedded");
  assert.equal(classifyTerm("münchen", "www.xn--mnchen-3ya.de")?.matchType, "exact");
  assert.equal(classifyTerm("münchen", "www.munchen.de")?.matchType, "homoglyph");
});

test("unrelated hostnames don't match", () => {
  assert.equal(classify(paypal, "example.com"), null);
});
