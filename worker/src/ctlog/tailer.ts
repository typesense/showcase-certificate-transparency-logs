import { sleep } from "../typesense.ts";
import type { Fetcher } from "./fetcher.ts";
import { parseMerkleTreeLeaf, parseNamesTile, parseTile, toCert, type Cert, type RawEntry } from "./leaf.ts";
import type { LogInfo } from "./loglist.ts";

export const TILE_WIDTH = 256;
export const PARTIAL_TILE_WAIT_MS = 60_000;
const MAX_BACKOFF_MS = 120_000;
const MAX_IDLE_POLL_MS = 30_000;
const PARALLEL_GET_ENTRIES = 2;

export interface LogStats {
  entries: number;
  parseFails: number;
  errors: number;
  lag: number;
  lastOk: number;
}

export function newLogStats(): LogStats {
  return { entries: 0, parseFails: 0, errors: 0, lag: 0, lastOk: 0 };
}

export function tilePath(index: number): string {
  let s = String(index);
  s = "0".repeat((3 - (s.length % 3)) % 3) + s;
  const parts: string[] = [];
  for (let i = 0; i < s.length; i += 3) parts.push(s.slice(i, i + 3));
  return parts.map((p, i) => (i < parts.length - 1 ? `x${p}` : p)).join("/");
}

export async function checkpointSize(fetcher: Fetcher, url: string, signal?: AbortSignal): Promise<number> {
  const lines = (await fetcher.get(`${url}checkpoint`, signal)).toString("utf8").split("\n", 3);
  if (lines.length < 2) throw new Error("malformed checkpoint");
  const raw = lines[1]!;
  if (!/^\d+$/.test(raw)) throw new Error(`malformed checkpoint size "${raw}"`);
  return Number(raw);
}

type Step = (signal: AbortSignal) => Promise<boolean>;

export interface TailerOptions {
  info: LogInfo;
  fetcher: Fetcher;
  emit: (cert: Cert) => void;
  stats: LogStats;
  pollMs: number;
  log: (message: string) => void;
  names?: boolean;
}

export class Tailer {
  readonly #info: LogInfo;
  readonly #fetcher: Fetcher;
  readonly #emit: (cert: Cert) => void;
  readonly #stats: LogStats;
  readonly #pollMs: number;
  readonly #log: (message: string) => void;
  readonly #names: boolean;

  constructor({ info, fetcher, emit, stats, pollMs, log, names = false }: TailerOptions) {
    this.#info = info;
    this.#fetcher = fetcher;
    this.#emit = emit;
    this.#stats = stats;
    this.#pollMs = pollMs;
    this.#log = log;
    this.#names = names;
  }

  run(signal: AbortSignal): Promise<void> {
    return this.#loop(signal, this.#info.kind === "static-ct-api" ? this.#tiledStep() : this.#rfc6962Step());
  }

  #emitEntries(entries: RawEntry[], signal: AbortSignal): void {
    for (const entry of entries) {
      if (signal.aborted) return;
      this.#stats.entries++;
      let cert: Cert;
      try {
        cert = toCert(entry, this.#info.name);
      } catch {
        this.#stats.parseFails++;
        continue;
      }
      if (cert.names.length > 0) this.#emit(cert);
    }
  }

  #emitCerts(certs: Cert[], signal: AbortSignal): void {
    for (const cert of certs) {
      if (signal.aborted) return;
      this.#stats.entries++;
      if (cert.names.length > 0) this.#emit(cert);
    }
  }

  #progress(lag: number): void {
    this.#stats.lastOk = Math.floor(Date.now() / 1000);
    this.#stats.lag = lag;
  }

  async #loop(signal: AbortSignal, step: Step): Promise<void> {
    let backoff = 0;
    let idle = this.#pollMs;
    let failing = false;
    while (!signal.aborted) {
      let wait: number;
      try {
        const grew = await step(signal);
        idle = grew ? this.#pollMs : Math.min(idle * 2, MAX_IDLE_POLL_MS);
        wait = idle;
        this.#stats.lastOk = Math.floor(Date.now() / 1000);
        if (failing) this.#log(`ctlog: ${this.#info.name}: recovered`);
        backoff = 0;
        failing = false;
      } catch (err) {
        if (signal.aborted) return;
        this.#stats.errors++;
        backoff = Math.min(Math.max(backoff * 2, 2000), MAX_BACKOFF_MS);
        wait = backoff;
        if (!failing) {
          this.#log(`ctlog: ${this.#info.name}: ${(err as Error).message} (retrying with backoff)`);
          failing = true;
        }
      }
      await sleep(wait, signal);
    }
  }

  #tiledStep(): Step {
    let next = 0;
    let started = false;
    let waitingSince = 0;
    let lastSize = 0;
    return async (signal) => {
      const size = await checkpointSize(this.#fetcher, this.#info.url, signal);
      const grew = size !== lastSize;
      lastSize = size;
      if (!started) {
        next = size;
        started = true;
        return true;
      }
      while (next < size) {
        const tile = Math.floor(next / TILE_WIDTH);
        let path = `${this.#info.url}${this.#names ? "tile/names/" : "tile/data/"}${tilePath(tile)}`;
        if ((tile + 1) * TILE_WIDTH > size) {
          if (waitingSince === 0) waitingSince = Date.now();
          if (Date.now() - waitingSince < PARTIAL_TILE_WAIT_MS) break;
          path += `.p/${size - tile * TILE_WIDTH}`;
        }
        const body = await this.#fetcher.get(path, signal);
        const offset = next - tile * TILE_WIDTH;
        let count: number;
        if (this.#names) {
          const { certs, error } = parseNamesTile(body, this.#info.name);
          if (error && certs.length === 0) throw new Error(`names tile ${tile}: ${error.message}`);
          if (offset < certs.length) this.#emitCerts(certs.slice(offset), signal);
          count = certs.length;
        } else {
          const { entries, error } = parseTile(body);
          if (error && entries.length === 0) throw new Error(`tile ${tile}: ${error.message}`);
          if (offset < entries.length) this.#emitEntries(entries.slice(offset), signal);
          count = entries.length;
        }
        next = tile * TILE_WIDTH + count;
        waitingSince = 0;
        this.#progress(size - next);
        if (signal.aborted) return grew;
      }
      this.#stats.lag = size - next;
      return grew || next < size;
    };
  }

  async #sthSize(signal: AbortSignal): Promise<number> {
    const body = await this.#fetcher.get(`${this.#info.url}ct/v1/get-sth`, signal);
    let sth: { tree_size?: unknown };
    try {
      sth = JSON.parse(body.toString("utf8")) as { tree_size?: unknown };
    } catch (err) {
      throw new Error(`get-sth: ${(err as Error).message}`);
    }
    if (typeof sth.tree_size !== "number" || !Number.isSafeInteger(sth.tree_size) || sth.tree_size < 0) {
      throw new Error("get-sth: no tree_size");
    }
    return sth.tree_size;
  }

  async #getEntries(start: number, end: number, signal: AbortSignal): Promise<RawEntry[]> {
    const body = await this.#fetcher.get(`${this.#info.url}ct/v1/get-entries?start=${start}&end=${end}`, signal);
    let parsed: { entries?: Array<{ leaf_input?: string }> };
    try {
      parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
    } catch (err) {
      throw new Error(`get-entries: ${(err as Error).message}`);
    }
    return (parsed.entries ?? []).map((e) => {
      try {
        return parseMerkleTreeLeaf(Buffer.from(e.leaf_input ?? "", "base64"));
      } catch {
        this.#stats.parseFails++;
        return { timestampMs: 0, isPrecert: false };
      }
    });
  }

  #rfc6962Step(): Step {
    let next = 0;
    let started = false;
    let batch = 256;
    let lastSize = 0;
    return async (signal) => {
      const size = await this.#sthSize(signal);
      const grew = size !== lastSize;
      lastSize = size;
      if (!started) {
        next = size;
        started = true;
        return true;
      }
      while (next < size) {
        const n = Math.min(PARALLEL_GET_ENTRIES, Math.ceil((size - next) / batch));
        const ranges = Array.from({ length: n }, (_, i) => {
          const start = next + i * batch;
          return [start, Math.min(start + batch, size) - 1] as const;
        });
        const results = await Promise.allSettled(ranges.map(([start, end]) => this.#getEntries(start, end, signal)));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          const entries = result.value;
          if (entries.length === 0) throw new Error("get-entries returned no entries");
          this.#emitEntries(entries, signal);
          next += entries.length;
          this.#progress(size - next);
          if (entries.length < batch && next < size) {
            batch = entries.length;
            break;
          }
        }
        if (signal.aborted) return grew;
      }
      this.#stats.lag = size - next;
      return grew;
    };
  }
}
