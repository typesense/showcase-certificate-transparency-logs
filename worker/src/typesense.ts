import { TOKEN_SEPARATORS } from "./normalize.ts";

export const HOSTS_COLLECTION = "ct_hosts";
export const ALERTS_COLLECTION = "ct_alerts";
export const STATS_COLLECTION = "ct_stats";

export interface HostDocument {
  id: string;
  hostname: string;
  hostname_unicode?: string;
  words?: string;
  skeleton: string;
  registered_domain: string;
  public_suffix: string;
  icann_domain: string;
  wildcard: boolean;
  issuer: string;
  ct_log: string;
  seen_at: number;
  indexed_at: number;
}

export type MatchType = "exact" | "homoglyph" | "embedded" | "typo";
export type Severity = "high" | "medium" | "low";

export interface AlertDocument {
  id: string;
  brand: string;
  term: string;
  hostname: string;
  hostname_unicode?: string;
  registered_domain: string;
  match_type: MatchType;
  severity: Severity;
  matched_token: string;
  issuer: string;
  seen_at: number;
  alerted_at: number;
}

export interface FieldSchema {
  name: string;
  type: string;
  facet?: boolean;
  index?: boolean;
  optional?: boolean;
  infix?: boolean;
}

export interface CollectionSchema {
  name: string;
  fields: FieldSchema[];
  token_separators?: string[];
  default_sorting_field?: string;
}

export const hostsSchema: CollectionSchema = {
  name: HOSTS_COLLECTION,
  token_separators: TOKEN_SEPARATORS,
  default_sorting_field: "indexed_at",
  fields: [
    { name: "hostname", type: "string", index: false, optional: true },
    { name: "hostname_unicode", type: "string", index: false, optional: true },
    { name: "words", type: "string", optional: true },
    { name: "skeleton", type: "string", infix: true },
    { name: "registered_domain", type: "string", facet: true },
    { name: "public_suffix", type: "string", facet: true },
    { name: "icann_domain", type: "string" },
    { name: "wildcard", type: "bool", facet: true },
    { name: "issuer", type: "string", facet: true },
    { name: "ct_log", type: "string", facet: true },
    { name: "seen_at", type: "int64" },
    { name: "indexed_at", type: "int64" },
  ],
};

export const alertsSchema: CollectionSchema = {
  name: ALERTS_COLLECTION,
  token_separators: TOKEN_SEPARATORS,
  default_sorting_field: "alerted_at",
  fields: [
    { name: "brand", type: "string", facet: true },
    { name: "term", type: "string", facet: true },
    { name: "hostname", type: "string" },
    { name: "hostname_unicode", type: "string", index: false, optional: true },
    { name: "registered_domain", type: "string", facet: true },
    { name: "match_type", type: "string", facet: true },
    { name: "severity", type: "string", facet: true },
    { name: "matched_token", type: "string" },
    { name: "issuer", type: "string", facet: true },
    { name: "seen_at", type: "int64" },
    { name: "alerted_at", type: "int64" },
  ],
};

export const statsSchema: CollectionSchema = {
  name: STATS_COLLECTION,
  fields: [{ name: ".*", type: "auto" }],
};

export const SCHEMAS = [hostsSchema, alertsSchema, statsSchema];

export class TypesenseError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(method: string, path: string, status: number, body: string) {
    super(`typesense ${method} ${path}: HTTP ${status}: ${body}`);
    this.status = status;
    this.body = body;
  }
}

export function isStatus(err: unknown, status: number): boolean {
  return err instanceof TypesenseError && err.status === status;
}

export interface ImportResult {
  success: boolean;
  error?: string;
  code?: number;
}

export interface SearchResponse<T> {
  found: number;
  search_time_ms?: number;
  hits?: Array<{ document: T }>;
}

export type QueryParams = { [key: string]: string | number | boolean | undefined };

const REQUEST_TIMEOUT_MS = 60_000;

function errorMessage(err: unknown): string {
  const cause = (err as Error).cause;
  return cause instanceof Error ? cause.message : (err as Error).message;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export class TypesenseClient {
  readonly base: string;
  readonly #key: string;

  constructor(baseUrl: string | URL, apiKey: string) {
    this.base = String(baseUrl).replace(/\/+$/, "");
    this.#key = apiKey;
  }

  async #request(
    method: string,
    path: string,
    { query, body, contentType, signal }: { query?: QueryParams; body?: string; contentType?: string; signal?: AbortSignal } = {},
  ): Promise<string> {
    let url = this.base + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
      const encoded = params.toString();
      if (encoded) url += `?${encoded}`;
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetch(url, {
      method,
      headers: { "x-typesense-api-key": this.#key, ...(contentType ? { "content-type": contentType } : {}) },
      ...(body !== undefined ? { body } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await res.text();
    if (res.status < 200 || res.status > 299) throw new TypesenseError(method, path, res.status, text.trim());
    return text;
  }

  async waitHealthy({
    timeoutMs = 5 * 60_000,
    log = console.log,
    signal,
  }: { timeoutMs?: number; log?: (message: string) => void; signal?: AbortSignal } = {}): Promise<void> {
    const started = Date.now();
    let lastLog = 0;
    for (;;) {
      let problem: string;
      try {
        const body = JSON.parse(await this.#request("GET", "/health", { signal })) as { ok?: boolean };
        if (body.ok) return;
        problem = "still loading its data";
      } catch (err) {
        if (signal?.aborted) throw err;
        problem = isStatus(err, 503) ? "still loading its data" : `not reachable (${errorMessage(err)})`;
      }
      const waited = Date.now() - started;
      if (waited >= timeoutMs) {
        throw new Error(`Typesense at ${this.base} is ${problem} after ${Math.round(waited / 1000)}s. Is \`docker compose up -d\` running?`);
      }
      if (Date.now() - lastLog >= 10_000) {
        log(`waiting for Typesense at ${this.base}: ${problem}`);
        lastLog = Date.now();
      }
      await sleep(1000, signal);
      if (signal?.aborted) throw signal.reason;
    }
  }

  async ensureCollection(schema: CollectionSchema, signal?: AbortSignal): Promise<boolean> {
    const path = `/collections/${encodeURIComponent(schema.name)}`;
    let existing: string;
    try {
      existing = await this.#request("GET", path, { signal });
    } catch (err) {
      if (!isStatus(err, 404)) throw err;
      await this.#request("POST", "/collections", {
        body: JSON.stringify(schema),
        contentType: "application/json",
        signal,
      });
      return true;
    }
    await this.#addMissingFields(path, schema, existing, signal);
    return false;
  }

  async #addMissingFields(path: string, schema: CollectionSchema, existing: string, signal?: AbortSignal): Promise<void> {
    const live = JSON.parse(existing) as { fields?: Array<{ name: string }> };
    const have = new Set((live.fields ?? []).map((f) => f.name));
    const missing = schema.fields.filter((f) => !have.has(f.name));
    if (missing.length === 0) return;
    await this.#request("PATCH", path, {
      body: JSON.stringify({ fields: missing }),
      contentType: "application/json",
      signal,
    });
  }

  async import(collection: string, action: string, docs: string[], signal?: AbortSignal): Promise<ImportResult[]> {
    const text = await this.#request("POST", `/collections/${encodeURIComponent(collection)}/documents/import`, {
      query: { action },
      body: docs.join("\n"),
      contentType: "text/plain",
      signal,
    });
    const results: ImportResult[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        results.push(JSON.parse(trimmed) as ImportResult);
      } catch (err) {
        throw new Error(`bad import result line: ${(err as Error).message}`);
      }
    }
    return results;
  }

  async search<T>(collection: string, params: object, signal?: AbortSignal): Promise<SearchResponse<T>> {
    const text = await this.#request("GET", `/collections/${encodeURIComponent(collection)}/documents/search`, {
      query: params as QueryParams,
      signal,
    });
    return JSON.parse(text) as SearchResponse<T>;
  }

  async deleteByFilter(collection: string, filter: string, signal?: AbortSignal): Promise<number> {
    const text = await this.#request("DELETE", `/collections/${encodeURIComponent(collection)}/documents`, {
      query: { filter_by: filter },
      signal,
    });
    return (JSON.parse(text) as { num_deleted?: number }).num_deleted ?? 0;
  }

  async upsert(collection: string, doc: object, signal?: AbortSignal): Promise<void> {
    await this.#request("POST", `/collections/${encodeURIComponent(collection)}/documents`, {
      query: { action: "upsert" },
      body: JSON.stringify(doc),
      contentType: "application/json",
      signal,
    });
  }

  async retrieveCollection(name: string): Promise<{ num_documents: number } | null> {
    try {
      return JSON.parse(await this.#request("GET", `/collections/${encodeURIComponent(name)}`)) as { num_documents: number };
    } catch (err) {
      if (isStatus(err, 404)) return null;
      throw err;
    }
  }
}
