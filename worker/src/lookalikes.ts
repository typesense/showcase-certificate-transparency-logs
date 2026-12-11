import type { Client } from "typesense";
import { classifyMatch, maxTyposFor, type Classification } from "./classify.ts";
import type { Brand } from "./config.ts";
import type { SearchQuery } from "./matcher.ts";
import { skeletonize, wordsOf } from "./normalize.ts";
import { HOSTS_COLLECTION, type HostDocument } from "./typesense.ts";

export interface LookalikeOptions {
  typos?: 0 | 1 | 2;
  issuer?: string;
  hours?: number;
}

export interface Lookalike {
  host: HostDocument;
  match: Classification;
}

export interface LookalikeSearch {
  brand: Brand;
  configured: boolean;
  results: Lookalike[];
  searchTimeMs: number;
  found: number;
  queries: SearchQuery[];
}

const PER_QUERY = 30;
const MIN_FUZZY_LETTERS = 3;
const MIN_INFIX_LETTERS = 4;
const INCLUDE_FIELDS = "hostname,hostname_unicode,skeleton,registered_domain,public_suffix,issuer,seen_at";
const TYPE_ORDER = { exact: 0, homoglyph: 1, embedded: 2, typo: 3 };
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

function quote(value: string): string {
  return "`" + value.replaceAll("`", "") + "`";
}

export interface TermQueries {
  exact: SearchQuery;
  lookalike?: SearchQuery;
  fuzzy?: SearchQuery;
  infix?: SearchQuery;
}

export function searchQueries(brand: Brand, term: string, options: LookalikeOptions = {}): TermQueries {
  const words = wordsOf(term.toLowerCase().normalize("NFC"));
  const skeleton = words.map(skeletonize);
  const joined = words.join("");
  const longest = words.reduce((a, b) => (b.length > a.length ? b : a), "");

  const filters: string[] = [];
  if (options.hours) filters.push(`indexed_at:>=${Math.floor(Date.now() / 1000) - options.hours * 3600}`);
  if (brand.ownedDomains.length > 0) filters.push(`icann_domain:!=[${brand.ownedDomains.map(quote).join(",")}]`);
  if (options.issuer) filters.push(`issuer:=${quote(options.issuer)}`);
  const base = {
    query_by: "skeleton",
    filter_by: filters.join(" && "),
    include_fields: INCLUDE_FIELDS,
    per_page: PER_QUERY,
    drop_tokens_threshold: 0,
    highlight_fields: "none",
  };

  const exact: SearchQuery = {
    ...base,
    q: words.length > 1 ? `"${words.join(" ")}"` : joined,
    query_by: "words",
    num_typos: 0,
    prefix: false,
  };
  if (joined.length < MIN_FUZZY_LETTERS) return { exact };

  const lookalike: SearchQuery = {
    ...base,
    q: skeleton.join(" "),
    filter_by: [base.filter_by, `words:! ${longest}`].filter(Boolean).join(" && "),
    num_typos: 0,
    prefix: false,
    infix: "off",
  };
  const fuzzy: SearchQuery = {
    ...base,
    q: skeleton.join(" "),
    num_typos: brand.maxTypos ?? maxTyposFor(brand, joined),
    prefix: true,
  };
  const longestSkeleton = skeletonize(longest);
  const infix: SearchQuery | undefined =
    longestSkeleton.length >= MIN_INFIX_LETTERS
      ? { ...base, q: longestSkeleton, num_typos: 0, prefix: false, infix: "always" }
      : undefined;
  return { exact, lookalike, fuzzy, ...(infix ? { infix } : {}) };
}

export async function findLookalikes(
  client: Client,
  brands: Brand[],
  rawTerm: string,
  options: LookalikeOptions = {},
): Promise<LookalikeSearch> {
  const term = rawTerm.trim().toLowerCase();
  const configured = brands.find((b) => b.terms.includes(term));
  const brand: Brand = {
    ...(configured ?? { name: term, terms: [term], ownedDomains: [] }),
    ...(options.typos !== undefined ? { maxTypos: options.typos } : {}),
  };

  const named = searchQueries(brand, term, options);
  const queries = Object.values(named);
  const documents = client.collections<HostDocument>(HOSTS_COLLECTION).documents();
  const responses = await Promise.all(queries.map((params) => documents.search(params)));
  const foundBy = (query: SearchQuery | undefined) => (query ? (responses[queries.indexOf(query)]?.found ?? 0) : 0);

  const seen = new Set<string>();
  const results: Lookalike[] = [];
  let searchTimeMs = 0;
  for (const response of responses) {
    searchTimeMs = Math.max(searchTimeMs, response.search_time_ms);
    for (const hit of response.hits ?? []) {
      if (seen.has(hit.document.hostname)) continue;
      seen.add(hit.document.hostname);
      const match = classifyMatch(brand, term, hit.document);
      if (match) results.push({ host: hit.document, match });
    }
  }
  results.sort(
    (a, b) =>
      TYPE_ORDER[a.match.matchType] - TYPE_ORDER[b.match.matchType] ||
      SEVERITY_ORDER[a.match.severity] - SEVERITY_ORDER[b.match.severity] ||
      b.host.seen_at - a.host.seen_at,
  );
  const singleWord = wordsOf(term).length === 1;
  const found = Math.max(
    singleWord ? foundBy(named.infix) : 0,
    foundBy(named.exact) + foundBy(named.lookalike),
    results.length,
  );
  return { brand, configured: configured !== undefined, results, searchTimeMs, found, queries };
}
