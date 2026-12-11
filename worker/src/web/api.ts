import { Client } from "typesense";
import type { Config } from "../config.ts";
import { findLookalikes } from "../lookalikes.ts";
import { parseSearchTerm } from "../normalize.ts";
import { HOSTS_COLLECTION, STATS_COLLECTION, type HostDocument } from "../typesense.ts";
import { recentView, searchResultView } from "./views.ts";

export function createClient(config: Pick<Config, "typesenseUrl" | "typesenseApiKey">): Client {
  const url = config.typesenseUrl;
  const protocol = url.protocol.replace(":", "");
  return new Client({
    nodes: [{ host: url.hostname, port: Number(url.port || (protocol === "https" ? 443 : 80)), protocol }],
    apiKey: config.typesenseApiKey,
    connectionTimeoutSeconds: 30,
    numRetries: 5,
    retryIntervalSeconds: 1,
    logLevel: "error",
  });
}

export interface FacetValue {
  value: string;
  count: number;
}

export class BadRequest extends Error {}

function quote(value: string): string {
  return "`" + value.replaceAll("`", "") + "`";
}

function intParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const raw = params.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequest(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

const MIN_TERM_LETTERS = 2;
const MAX_TERM_LENGTH = 253;
const MAX_TERM_WORDS = 8;

export async function searchNames(client: Client, params: URLSearchParams) {
  const term = parseSearchTerm(params.get("term") ?? "");
  if (term.words.join("").length < MIN_TERM_LETTERS) {
    throw new BadRequest(`term must have at least ${MIN_TERM_LETTERS} letters or digits`);
  }
  if (term.text.length > MAX_TERM_LENGTH || term.words.length > MAX_TERM_WORDS) {
    throw new BadRequest(`term must be at most ${MAX_TERM_LENGTH} characters and ${MAX_TERM_WORDS} words`);
  }
  const search = await findLookalikes(client, [], term.text);
  return {
    term: term.text,
    searchTimeMs: search.searchTimeMs,
    found: Math.max(search.found, search.results.length),
    results: search.results.map(searchResultView),
    queries: search.queries,
  };
}

export const RECENT_WINDOW_SECONDS = 600;

export async function recentNames(client: Client, params: URLSearchParams) {
  const suffix = params.get("suffix")?.trim().toLowerCase() || "";
  const wildcard = params.get("wildcard");
  if (wildcard !== null && wildcard !== "" && wildcard !== "true" && wildcard !== "false") {
    throw new BadRequest("wildcard must be true or false");
  }
  const limit = intParam(params, "limit", 12, 1, 50);
  const window = `indexed_at:>=${Math.floor(Date.now() / 1000) - RECENT_WINDOW_SECONDS}`;
  const filters = [
    window,
    ...(suffix ? [`public_suffix:=${quote(suffix)}`] : []),
    ...(wildcard ? [`wildcard:=${wildcard}`] : []),
  ];

  const documents = client.collections<HostDocument>(HOSTS_COLLECTION).documents();
  const base = { q: "*", sort_by: "indexed_at:desc,seen_at:desc", max_facet_values: 8 };
  const [main, suffixes] = await Promise.all([
    documents.search({
      ...base,
      filter_by: filters.join(" && "),
      facet_by: "public_suffix,wildcard",
      per_page: limit,
      include_fields: "hostname,hostname_unicode,public_suffix,wildcard,ct_log,seen_at",
    }),
    suffix
      ? documents.search({
          ...base,
          filter_by: [window, ...(wildcard ? [`wildcard:=${wildcard}`] : [])].join(" && "),
          facet_by: "public_suffix",
          per_page: 0,
        })
      : null,
  ]);

  const facets: Record<string, FacetValue[]> = {};
  for (const response of [main, suffixes]) {
    for (const facet of response?.facet_counts ?? []) {
      facets[String(facet.field_name)] = facet.counts.map((c) => ({ value: c.value, count: c.count }));
    }
  }
  return {
    found: main.found,
    windowMinutes: RECENT_WINDOW_SECONDS / 60,
    searchTimeMs: main.search_time_ms,
    names: (main.hits ?? []).map((hit) => recentView(hit.document)),
    facets,
  };
}

const STATS_FRESH_SECONDS = 30;

interface PipelineStats {
  updated_at: number;
  certs_per_second: number;
  hosts_per_second: number;
  logs_active: number;
  logs_failing: number;
}

export async function liveStats(client: Client, config: Pick<Config, "retentionHours">) {
  const now = Math.floor(Date.now() / 1000);
  const [stats, hosts] = await Promise.all([
    client
      .collections(STATS_COLLECTION)
      .documents()
      .search({ q: "*", filter_by: "id:=pipeline", per_page: 1 })
      .then((r) => (r.hits?.[0]?.document as unknown as PipelineStats | undefined) ?? null)
      .catch(() => null),
    client.collections(HOSTS_COLLECTION).documents().search({ q: "*", per_page: 0 }).then((r) => r.found),
  ]);
  const running = stats !== null && now - stats.updated_at < STATS_FRESH_SECONDS;
  return {
    pipeline: running
      ? {
          certsPerSecond: stats.certs_per_second,
          hostsPerSecond: stats.hosts_per_second,
          logsActive: stats.logs_active,
        }
      : null,
    hosts,
    retentionHours: config.retentionHours,
  };
}
