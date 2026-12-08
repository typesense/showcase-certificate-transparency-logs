import { createHash } from "node:crypto";
import { classifyMatch, maxTyposFor } from "./classify.ts";
import type { Brand } from "./config.ts";
import { skeletonize } from "./normalize.ts";
import {
  ALERTS_COLLECTION,
  HOSTS_COLLECTION,
  type AlertDocument,
  type HostDocument,
  type ImportResult,
  type SearchResponse,
} from "./typesense.ts";

const PER_PAGE = 250;
const MAX_PAGES = 20;
const OVERLAP_SECONDS = 30;

function quote(value: string): string {
  return "`" + value.replaceAll("`", "") + "`";
}

export interface SearchQuery {
  q: string;
  query_by: string;
  filter_by: string;
  include_fields: string;
  per_page: number;
  drop_tokens_threshold: number;
  num_typos: number;
  prefix: boolean;
  exhaustive_search?: boolean;
  max_candidates?: number;
  infix?: "always" | "off";
  page?: number;
  highlight_fields?: string;
}

export interface MatcherClient {
  search<T>(collection: string, params: SearchQuery): Promise<SearchResponse<T>>;
  import(collection: string, action: string, docs: string[]): Promise<ImportResult[]>;
}

export function searchesForTerm(brand: Brand, term: string, sinceSeconds: number): SearchQuery[] {
  const filters = sinceSeconds > 0 ? [`indexed_at:>=${sinceSeconds}`] : [];
  if (brand.ownedDomains.length > 0) {
    filters.push(`icann_domain:!=[${brand.ownedDomains.map(quote).join(",")}]`);
  }
  const common = {
    q: skeletonize(term),
    query_by: "skeleton",
    filter_by: filters.join(" && "),
    include_fields: "hostname,hostname_unicode,skeleton,registered_domain,public_suffix,issuer,seen_at",
    per_page: PER_PAGE,
    drop_tokens_threshold: 0,
  };
  return [
    {
      ...common,
      num_typos: maxTyposFor(brand, term),
      prefix: true,
      exhaustive_search: true,
      max_candidates: 1000,
    },
    { ...common, num_typos: 0, prefix: false, infix: "always" as const },
  ];
}

export interface MatcherOptions {
  client: MatcherClient;
  brands: Brand[];
  initialLookbackSeconds: number;
  onAlert?: (alert: AlertDocument) => void;
  log?: (message: string) => void;
}

export class Matcher {
  readonly stats = { runs: 0, candidates: 0, alerts: 0, lastRunMs: 0 };
  readonly #client: MatcherClient;
  readonly #brands: Brand[];
  readonly #onAlert: (alert: AlertDocument) => void;
  readonly #log: (message: string) => void;
  #since: number;
  #running = false;

  constructor({ client, brands, initialLookbackSeconds, onAlert = () => {}, log = console.log }: MatcherOptions) {
    this.#client = client;
    this.#brands = brands;
    this.#onAlert = onAlert;
    this.#log = log;
    this.#since = Math.floor(Date.now() / 1000) - initialLookbackSeconds;
  }

  async run(): Promise<AlertDocument[]> {
    if (this.#running) return [];
    this.#running = true;
    const started = Date.now();
    const startedSeconds = Math.floor(started / 1000);
    try {
      const alerts = new Map<string, AlertDocument>();
      for (const brand of this.#brands) {
        for (const term of brand.terms) {
          for (const params of searchesForTerm(brand, term, this.#since)) {
            for (const host of await this.#searchAll(params)) {
              this.stats.candidates++;
              const match = classifyMatch(brand, term, host);
              if (!match) continue;
              const id = createHash("sha1").update(`${brand.name}|${host.hostname}`).digest("hex");
              const existing = alerts.get(id);
              if (existing && severityRank(existing.severity) >= severityRank(match.severity)) continue;
              alerts.set(id, {
                id,
                brand: brand.name,
                term,
                hostname: host.hostname,
                ...(host.hostname_unicode ? { hostname_unicode: host.hostname_unicode } : {}),
                registered_domain: host.registered_domain,
                match_type: match.matchType,
                severity: match.severity,
                matched_token: match.matchedToken,
                issuer: host.issuer,
                seen_at: host.seen_at,
                alerted_at: startedSeconds,
              });
            }
          }
        }
      }

      const fresh = await this.#storeNew([...alerts.values()]);
      for (const alert of fresh) this.#onAlert(alert);
      this.#since = startedSeconds - OVERLAP_SECONDS;
      this.stats.runs++;
      this.stats.alerts += fresh.length;
      return fresh;
    } finally {
      this.stats.lastRunMs = Date.now() - started;
      this.#running = false;
    }
  }

  async #searchAll(params: SearchQuery): Promise<HostDocument[]> {
    const hits: HostDocument[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await this.#client.search<HostDocument>(HOSTS_COLLECTION, { ...params, page });
      for (const hit of result.hits ?? []) hits.push(hit.document);
      if (page * PER_PAGE >= result.found) return hits;
    }
    this.#log(`matcher: "${params.q}" matched more than ${MAX_PAGES * PER_PAGE} hostnames; the rest were skipped`);
    return hits;
  }

  async #storeNew(alerts: AlertDocument[]): Promise<AlertDocument[]> {
    if (alerts.length === 0) return [];
    let results: ImportResult[];
    try {
      results = await this.#client.import(ALERTS_COLLECTION, "create", alerts.map((a) => JSON.stringify(a)));
    } catch (err) {
      throw new Error(`storing alerts: ${(err as Error).message}`);
    }
    const fresh: AlertDocument[] = [];
    results.slice(0, alerts.length).forEach((result, i) => {
      if (result.success) fresh.push(alerts[i]!);
      else if (result.code !== 409) this.#log(`matcher: could not store alert: ${result.error}`);
    });
    return fresh;
  }
}

function severityRank(severity: AlertDocument["severity"]): number {
  return { low: 0, medium: 1, high: 2 }[severity];
}
