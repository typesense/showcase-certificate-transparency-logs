import type { Client } from "typesense";
import { classifyMatch, type Classification } from "./classify.ts";
import type { Brand } from "./config.ts";
import { searchesForTerm, type SearchQuery } from "./matcher.ts";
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
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
const TYPE_ORDER = { homoglyph: 0, exact: 1, embedded: 2, typo: 3 };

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

  const since = options.hours ? Math.floor(Date.now() / 1000) - options.hours * 3600 : 0;
  const [wordQuery, infixQuery] = searchesForTerm(brand, term, since);
  const homoglyphQuery: SearchQuery = {
    ...infixQuery!,
    infix: "off",
    filter_by: [infixQuery!.filter_by, `words:! ${term}`].filter(Boolean).join(" && "),
  };
  const queries = [homoglyphQuery, wordQuery!, infixQuery!].map((params) => ({
    ...params,
    per_page: PER_QUERY,
    highlight_fields: "none",
    ...(options.issuer
      ? {
          filter_by: [params.filter_by, `issuer:=${"`" + options.issuer.replaceAll("`", "") + "`"}`]
            .filter(Boolean)
            .join(" && "),
        }
      : {}),
  }));

  const documents = client.collections<HostDocument>(HOSTS_COLLECTION).documents();
  const responses = await Promise.all(queries.map((params) => documents.search(params)));

  const seen = new Set<string>();
  const results: Lookalike[] = [];
  let searchTimeMs = 0;
  let found = 0;
  for (const response of responses) {
    searchTimeMs = Math.max(searchTimeMs, response.search_time_ms);
    found = Math.max(found, response.found);
    for (const hit of response.hits ?? []) {
      if (seen.has(hit.document.hostname)) continue;
      seen.add(hit.document.hostname);
      const match = classifyMatch(brand, term, hit.document);
      if (match) results.push({ host: hit.document, match });
    }
  }
  results.sort(
    (a, b) =>
      SEVERITY_ORDER[a.match.severity] - SEVERITY_ORDER[b.match.severity] ||
      TYPE_ORDER[a.match.matchType] - TYPE_ORDER[b.match.matchType] ||
      b.host.seen_at - a.host.seen_at,
  );
  return { brand, configured: configured !== undefined, results, searchTimeMs, found, queries };
}
