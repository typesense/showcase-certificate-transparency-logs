import { Fetcher } from "./fetcher.ts";
import type { Cert } from "./leaf.ts";
import { fetchLogList, type LogInfo, type LogKind } from "./loglist.ts";
import { TILE_WIDTH, Tailer, checkpointSize, newLogStats, tilePath, type LogStats } from "./tailer.ts";

const REFRESH_MS = 6 * 60 * 60 * 1000;
const PROBE_CONCURRENCY = 8;
const TILED_POLL_MS = 2000;
const RFC6962_POLL_MS = 3000;

export interface LogSnapshot {
  name: string;
  kind: LogKind;
  entries: number;
  parseFails: number;
  errors: number;
  lag: number;
  lastOk: number;
}

interface Running {
  info: LogInfo;
  stats: LogStats;
  abort: AbortController;
}

export interface LogManagerOptions {
  listUrl: string;
  userAgent: string;
  emit: (cert: Cert) => void;
  log: (message: string) => void;
  namesOnly: boolean;
  refreshMs?: number;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export class LogManager {
  readonly fetcher: Fetcher;
  readonly #listUrl: string;
  readonly #emit: (cert: Cert) => void;
  readonly #log: (message: string) => void;
  readonly #namesOnly: boolean;
  readonly #refreshMs: number;
  readonly #logs = new Map<string, Running>();
  readonly #namesSupport = new Map<string, boolean>();
  #timer: NodeJS.Timeout | undefined;
  #syncing: Promise<void> | undefined;

  constructor({ listUrl, userAgent, emit, log, namesOnly, refreshMs = REFRESH_MS }: LogManagerOptions) {
    this.fetcher = new Fetcher(userAgent);
    this.#listUrl = listUrl;
    this.#emit = emit;
    this.#log = log;
    this.#namesOnly = namesOnly;
    this.#refreshMs = refreshMs;
  }

  async start(signal: AbortSignal): Promise<void> {
    await this.#sync(signal);
    this.#timer = setInterval(() => {
      if (this.#syncing) return;
      this.#syncing = this.#sync(signal)
        .catch((err: Error) => {
          if (!signal.aborted) this.#log(`ctlog: log list refresh failed, keeping the current logs: ${err.message}`);
        })
        .finally(() => (this.#syncing = undefined));
    }, this.#refreshMs);
    signal.addEventListener("abort", () => this.stop(), { once: true });
  }

  stop(): void {
    clearInterval(this.#timer);
    for (const running of this.#logs.values()) running.abort.abort();
    this.fetcher.close();
  }

  async #servesNames(info: LogInfo, signal: AbortSignal): Promise<boolean> {
    const cached = this.#namesSupport.get(info.id);
    if (cached !== undefined) return cached;
    let ok = false;
    let failed = false;
    try {
      const size = await checkpointSize(this.fetcher, info.url, signal);
      if (size > 0) {
        let path = `${info.url}tile/names/`;
        path += size >= TILE_WIDTH ? tilePath(Math.floor(size / TILE_WIDTH) - 1) : `${tilePath(0)}.p/${size}`;
        try {
          await this.fetcher.get(path, signal);
          ok = true;
        } catch {
          failed = true;
        }
      }
    } catch {
      failed = true;
    }
    if (!failed || ok) this.#namesSupport.set(info.id, ok);
    return ok;
  }

  async #sync(signal: AbortSignal): Promise<void> {
    const infos = await fetchLogList(this.fetcher, this.#listUrl, signal);
    const keep = this.#namesOnly
      ? await mapLimit(infos, PROBE_CONCURRENCY, (info) =>
          info.kind === "static-ct-api" ? this.#servesNames(info, signal) : Promise.resolve(false),
        )
      : infos.map(() => true);
    if (signal.aborted) return;
    const want = new Map<string, LogInfo>();
    infos.forEach((info, i) => {
      if (keep[i]) want.set(info.id, info);
    });

    let started = 0;
    let stopped = 0;
    for (const [id, running] of this.#logs) {
      if (want.has(id)) continue;
      running.abort.abort();
      this.#logs.delete(id);
      stopped++;
    }
    for (const [id, info] of want) {
      if (this.#logs.has(id)) continue;
      const running: Running = { info, stats: newLogStats(), abort: new AbortController() };
      this.#logs.set(id, running);
      const tailer = new Tailer({
        info,
        fetcher: this.fetcher,
        emit: this.#emit,
        stats: running.stats,
        pollMs: info.kind === "static-ct-api" ? TILED_POLL_MS : RFC6962_POLL_MS,
        log: this.#log,
        names: this.#namesOnly,
      });
      void tailer.run(AbortSignal.any([signal, running.abort.signal]));
      started++;
    }
    const mode = this.#namesOnly ? "names tiles only" : "full entries from every log";
    this.#log(`ctlog: following ${this.#logs.size} logs, ${mode} (${started} started, ${stopped} stopped)`);
  }

  snapshot(): LogSnapshot[] {
    return [...this.#logs.values()]
      .map(({ info, stats }) => ({ name: info.name, kind: info.kind, ...stats }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
