import { createHash, randomInt } from "node:crypto";
import type { Cert } from "./ctlog/leaf.ts";
import { normalizeHostname } from "./normalize.ts";
import { HOSTS_COLLECTION, isStatus, sleep, type HostDocument, type ImportResult } from "./typesense.ts";

export interface Importer {
  import(collection: string, action: string, docs: string[], signal?: AbortSignal): Promise<ImportResult[]>;
}

export interface IndexerStats {
  certificates: number;
  hostnames: number;
  duplicates: number;
  rejected: number;
  indexed: number;
  importErrors: number;
  dropped: number;
  queued: number;
  lastCert: number;
}

function hash53(key: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export class RecentSet {
  readonly #seed = randomInt(2 ** 31);
  readonly #capacity: number;
  #current = new Set<number>();
  #previous = new Set<number>();

  constructor(capacity: number) {
    this.#capacity = capacity;
  }

  seen(key: string): boolean {
    const k = hash53(key, this.#seed);
    if (this.#current.has(k)) return true;
    const seen = this.#previous.has(k);
    this.#current.add(k);
    if (this.#current.size >= this.#capacity) {
      this.#previous = this.#current;
      this.#current = new Set();
    }
    return seen;
  }
}

export function hostId(hostname: string): string {
  return createHash("sha1").update(hostname).digest("hex");
}

export interface IndexerOptions {
  client: Importer;
  batchSize: number;
  batchIntervalMs: number;
  maxBatches?: number;
  shutdownBudgetMs?: number;
  log?: (message: string) => void;
}

const IMPORT_TIMEOUT_MS = 60_000;
const BUSY_RETRIES = 60;

export class Indexer {
  readonly stats: IndexerStats = {
    certificates: 0, hostnames: 0, duplicates: 0, rejected: 0, indexed: 0, importErrors: 0, dropped: 0, queued: 0, lastCert: 0,
  };
  readonly #client: Importer;
  readonly #batchSize: number;
  readonly #batchIntervalMs: number;
  readonly #maxBatches: number;
  readonly #shutdownBudgetMs: number;
  readonly #log: (message: string) => void;
  readonly #recent = new RecentSet(500_000);
  #pending: HostDocument[] = [];
  readonly #batches: HostDocument[][] = [];
  #wake: (() => void) | undefined;
  #timer: NodeJS.Timeout | undefined;
  #importing: Promise<void> | undefined;
  #stopAt = 0;

  constructor({ client, batchSize, batchIntervalMs, maxBatches = 50, shutdownBudgetMs = 20_000, log = console.log }: IndexerOptions) {
    this.#client = client;
    this.#batchSize = batchSize;
    this.#batchIntervalMs = batchIntervalMs;
    this.#maxBatches = maxBatches;
    this.#shutdownBudgetMs = shutdownBudgetMs;
    this.#log = log;
  }

  start(): void {
    this.#timer = setInterval(() => this.#flush(), this.#batchIntervalMs);
    this.#importing = this.#importLoop();
  }

  async stop(): Promise<void> {
    if (this.#stopAt !== 0) return this.#importing;
    this.#stopAt = Date.now();
    clearInterval(this.#timer);
    this.#flush();
    this.#wake?.();
    await this.#importing;
  }

  add(cert: Cert): void {
    if (this.#stopAt !== 0) return;
    this.stats.certificates++;
    this.stats.lastCert = Math.floor(Date.now() / 1000);
    for (const raw of cert.names) {
      this.stats.hostnames++;
      const host = normalizeHostname(raw);
      if (!host) {
        this.stats.rejected++;
        continue;
      }
      if (this.#recent.seen(host.hostname)) {
        this.stats.duplicates++;
        continue;
      }
      this.#pending.push({
        id: hostId(host.hostname),
        hostname: host.hostname,
        ...(host.unicode ? { hostname_unicode: host.unicode } : {}),
        words: host.unicode ?? host.hostname,
        skeleton: host.skeleton,
        registered_domain: host.registeredDomain,
        public_suffix: host.publicSuffix,
        icann_domain: host.icannDomain,
        wildcard: host.wildcard,
        issuer: cert.issuer,
        ct_log: cert.log,
        seen_at: cert.timestamp,
        indexed_at: 0,
      });
      this.stats.queued++;
    }
    if (this.#pending.length >= this.#batchSize) this.#flush();
  }

  #flush(): void {
    const pending = this.#pending;
    this.#pending = [];
    for (let i = 0; i < pending.length; i += this.#batchSize) {
      const batch = pending.slice(i, i + this.#batchSize);
      if (this.#batches.length >= this.#maxBatches) {
        this.stats.dropped += batch.length;
        this.stats.queued -= batch.length;
        continue;
      }
      this.#batches.push(batch);
    }
    this.#wake?.();
  }

  #shutdownLeftMs(): number {
    if (this.#stopAt === 0) return 60_000;
    return this.#shutdownBudgetMs - (Date.now() - this.#stopAt);
  }

  #discard(batch: HostDocument[]): void {
    this.stats.dropped += batch.length;
    this.stats.queued -= batch.length;
  }

  async #importLoop(): Promise<void> {
    let busyLogged = false;
    for (;;) {
      const batch = this.#batches.shift();
      if (!batch) {
        if (this.#stopAt !== 0) return;
        await new Promise<void>((resolve) => (this.#wake = resolve));
        this.#wake = undefined;
        continue;
      }
      for (let attempt = 0; ; attempt++) {
        const now = Math.floor(Date.now() / 1000);
        const docs = batch.map((doc) => {
          doc.indexed_at = now;
          return JSON.stringify(doc);
        });
        const left = this.#shutdownLeftMs();
        if (left <= 0) {
          this.#discard(batch);
          break;
        }
        let results: ImportResult[] | undefined;
        let error: unknown;
        try {
          results = await this.#client.import(HOSTS_COLLECTION, "upsert", docs, AbortSignal.timeout(Math.min(left, IMPORT_TIMEOUT_MS)));
        } catch (err) {
          error = err;
        }
        if (isStatus(error, 503)) {
          if (attempt < BUSY_RETRIES && this.#shutdownLeftMs() > 1000) {
            if (!busyLogged) {
              this.#log(`indexer: Typesense is busy (${(error as Error).message}); holding hostnames and retrying`);
              busyLogged = true;
            }
            await sleep(1000);
            continue;
          }
          if (this.#stopAt !== 0) {
            this.#discard(batch);
            break;
          }
        }
        if (busyLogged && !error) {
          this.#log("indexer: Typesense is accepting writes again");
          busyLogged = false;
        }
        this.stats.queued -= batch.length;
        if (error || !results) {
          this.stats.importErrors += batch.length;
          this.#log(`indexer: batch of ${batch.length} failed: ${(error as Error).message}`);
          break;
        }
        for (const result of results) {
          if (result.success) {
            this.stats.indexed++;
          } else if (++this.stats.importErrors <= 5) {
            this.#log(`indexer: import error: ${result.error}`);
          }
        }
        break;
      }
    }
  }
}
