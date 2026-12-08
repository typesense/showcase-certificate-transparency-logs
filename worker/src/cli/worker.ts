import { createServer, type Server } from "node:http";
import { loadConfig, loadEnvFiles, type Config } from "../config.ts";
import { userAgent } from "../ctlog/fetcher.ts";
import { LogManager } from "../ctlog/manager.ts";
import { Indexer } from "../indexer.ts";
import { Matcher } from "../matcher.ts";
import {
  ALERTS_COLLECTION,
  HOSTS_COLLECTION,
  SCHEMAS,
  STATS_COLLECTION,
  TypesenseClient,
  isStatus,
  sleep,
} from "../typesense.ts";
import { formatAlert } from "./format.ts";

const BEHIND_THRESHOLD = 20_000;
const HEALTH_GRACE_MS = 3 * 60_000;
const HEALTH_STALL_MS = 2 * 60_000;
const LOG_FAILING_MS = 2 * 60_000;
const RATE_WINDOW_MS = 11_000;

function log(message: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
}

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h ? `${h}h` : ""}${h || m ? `${m}m` : ""}${s}s`;
}

function every(signal: AbortSignal, intervalMs: number, now: boolean, fn: () => unknown): void {
  void (async () => {
    if (now) await fn();
    let next = Date.now() + intervalMs;
    while (!signal.aborted) {
      await sleep(Math.max(0, next - Date.now()), signal);
      if (signal.aborted) return;
      await fn();
      next += intervalMs;
      while (next <= Date.now()) next += intervalMs;
    }
  })();
}

function serveHealth(addr: string, indexer: Indexer, startedAt: number): Server {
  const colon = addr.lastIndexOf(":");
  const host = addr.slice(0, colon).replace(/^\[|\]$/g, "");
  const port = Number(addr.slice(colon + 1));
  const server = createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== "/healthz") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("404 page not found\n");
      return;
    }
    const sinceCert = Date.now() - indexer.stats.lastCert * 1000;
    if (Date.now() - startedAt < HEALTH_GRACE_MS || sinceCert < HEALTH_STALL_MS) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok\n");
      return;
    }
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end(`no certificates for ${formatDuration(sinceCert)}\n`);
  });
  server.on("error", (err) => log(`health: ${err.message}`));
  server.listen(port, host || undefined);
  return server;
}

class StatsReporter {
  readonly #indexer: Indexer;
  readonly #matcher: Matcher;
  readonly #logs: LogManager;
  readonly #startedAt: number;
  #samples: Array<{ at: number; certificates: number; indexed: number }> = [];
  #cpu = { at: performance.now(), usage: process.cpuUsage() };

  constructor(indexer: Indexer, matcher: Matcher, logs: LogManager, startedAt: number) {
    this.#indexer = indexer;
    this.#matcher = matcher;
    this.#logs = logs;
    this.#startedAt = startedAt;
  }

  #rates(): [number, number] {
    const now = { at: Date.now(), certificates: this.#indexer.stats.certificates, indexed: this.#indexer.stats.indexed };
    this.#samples.push(now);
    while (this.#samples.length > 1 && now.at - this.#samples[0]!.at > RATE_WINDOW_MS) this.#samples.shift();
    const first = this.#samples[0]!;
    const secs = (now.at - first.at) / 1000;
    if (secs <= 0) return [0, 0];
    return [(now.certificates - first.certificates) / secs, (now.indexed - first.indexed) / secs];
  }

  #logCounts() {
    let active = 0;
    let failing = 0;
    const behind: string[] = [];
    const now = Date.now();
    for (const l of this.#logs.snapshot()) {
      if (now - l.lastOk * 1000 > LOG_FAILING_MS) failing++;
      else active++;
      if (l.lag > BEHIND_THRESHOLD) behind.push(`${l.name} (${l.lag} behind)`);
    }
    return { active, failing, behind };
  }

  document() {
    const [certRate, hostRate] = this.#rates();
    const { active, failing, behind } = this.#logCounts();
    const s = this.#indexer.stats;
    return {
      id: "pipeline",
      updated_at: Math.floor(Date.now() / 1000),
      started_at: Math.floor(this.#startedAt / 1000),
      certs_per_second: Math.trunc(certRate),
      hosts_per_second: Math.trunc(hostRate),
      certificates: s.certificates,
      hostnames: s.hostnames,
      indexed: s.indexed,
      duplicates: s.duplicates,
      rejected: s.rejected,
      queued: s.queued,
      dropped: s.dropped,
      import_errors: s.importErrors,
      alerts: this.#matcher.stats.alerts,
      last_match_ms: this.#matcher.stats.lastRunMs,
      logs_active: active,
      logs_failing: failing,
      logs_behind: behind.length,
    };
  }

  #process(): { rssMb: number; cpuPercent: number } {
    const at = performance.now();
    const usage = process.cpuUsage();
    const cpuMicros = usage.user - this.#cpu.usage.user + (usage.system - this.#cpu.usage.system);
    const wallMicros = (at - this.#cpu.at) * 1000;
    this.#cpu = { at, usage };
    return {
      rssMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      cpuPercent: wallMicros > 0 ? Math.round((cpuMicros / wallMicros) * 100) : 0,
    };
  }

  line(): string {
    const d = this.document();
    const { rssMb, cpuPercent } = this.#process();
    let line =
      `stats: ${d.certs_per_second} certs/s, ${d.hosts_per_second} new hosts/s | total certs ${d.certificates}, ` +
      `indexed ${d.indexed}, dupes ${d.duplicates}, rejected ${d.rejected}, queued ${d.queued}, dropped ${d.dropped}, ` +
      `import errors ${d.import_errors} | alerts ${d.alerts}, last match run ${d.last_match_ms}ms | ` +
      `logs ${d.logs_active} ok, ${d.logs_failing} failing, ${d.logs_behind} behind | rss ${rssMb} MB, cpu ${cpuPercent}%`;
    const { behind } = this.#logCounts();
    if (behind.length > 0) line += `\n  behind: ${behind.join(", ")}`;
    return line;
  }
}

async function ensureCollections(ts: TypesenseClient, config: Config, signal: AbortSignal): Promise<void> {
  for (const schema of SCHEMAS) {
    if (schema.name === ALERTS_COLLECTION && !config.brandMatching) continue;
    let created: boolean;
    for (let wait = 0; ; wait++) {
      try {
        created = await ts.ensureCollection(schema, signal);
        break;
      } catch (err) {
        if (!isStatus(err, 503) || wait >= 90) throw new Error(`creating collection ${schema.name}: ${(err as Error).message}`);
        if (wait === 0) log("Typesense is still catching up on writes; waiting");
        await sleep(2000, signal);
        if (signal.aborted) throw signal.reason;
      }
    }
    if (created) log(`created collection ${schema.name}`);
  }
}

const controller = new AbortController();

function onSignal(): void {
  if (controller.signal.aborted) process.exit(1);
  controller.abort();
}

async function main(): Promise<void> {
  loadEnvFiles();
  const config = loadConfig();
  const processStartedAt = Date.now();
  const { signal } = controller;
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  const ts = new TypesenseClient(config.typesenseUrl, config.typesenseApiKey);
  const indexer = new Indexer({ client: ts, batchSize: config.batchSize, batchIntervalMs: config.batchIntervalMs, log });
  const health = config.healthAddr ? serveHealth(config.healthAddr, indexer, processStartedAt) : undefined;

  await ts.waitHealthy({ log, signal });
  await ensureCollections(ts, config, signal);

  const matcher = new Matcher({
    client: ts,
    brands: config.brands,
    initialLookbackSeconds: config.retentionHours * 3600,
    onAlert: (alert) => console.log(formatAlert(alert)),
    log,
  });
  const logs = new LogManager({
    listUrl: config.logListUrl,
    userAgent: userAgent(config.ctContact),
    emit: (cert) => indexer.add(cert),
    log,
    namesOnly: config.ctNamesOnly,
  });
  if (!config.ctContact) {
    log("CT_CONTACT is not set: some CT log operators (Geomys, for one) rate-limit clients without a contact in their User-Agent, so their logs will lag");
  }

  indexer.start();
  try {
    await logs.start(signal);
  } catch (err) {
    controller.abort();
    await indexer.stop();
    health?.close();
    throw new Error(`loading the CT log list: ${(err as Error).message}`);
  }
  const startedAt = Date.now();

  if (config.brandMatching) {
    every(signal, config.matchIntervalSeconds * 1000, true, () =>
      matcher.run().catch((err: Error) => {
        if (!signal.aborted) log(`matcher: run failed: ${err.message}`);
      }),
    );
  }
  every(signal, 60_000, true, async () => {
    const cutoff = Math.floor(Date.now() / 1000) - config.retentionHours * 3600;
    try {
      const removed = await ts.deleteByFilter(HOSTS_COLLECTION, `indexed_at:<${cutoff}`, signal);
      if (removed > 0) log(`retention: removed ${removed} hostnames older than ${config.retentionHours}h`);
    } catch (err) {
      if (!signal.aborted) log(`retention: delete failed: ${(err as Error).message}`);
    }
  });
  const stats = new StatsReporter(indexer, matcher, logs, startedAt);
  every(signal, 5000, false, async () => {
    try {
      await ts.upsert(STATS_COLLECTION, stats.document(), signal);
    } catch (err) {
      if (!signal.aborted) log(`stats: could not write ct_stats: ${(err as Error).message}`);
    }
  });
  every(signal, 30_000, false, () => log(stats.line()));

  log(
    config.brandMatching
      ? `indexing names for ${config.retentionHours}h, matching ${config.brands.length} brands every ${config.matchIntervalSeconds}s`
      : `indexing names for ${config.retentionHours}h; brand matching is off`,
  );

  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  log("shutting down: importing queued hostnames");
  await indexer.stop();
  health?.close();
}

main().then(
  () => process.exit(0),
  (err: Error) => {
    if (controller.signal.aborted) process.exit(0);
    console.error(`worker: ${err.message}`);
    process.exit(1);
  },
);
