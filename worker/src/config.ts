import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Brand {
  name: string;
  terms: string[];
  ownedDomains: string[];
  ignoreTokens?: string[];
  maxTypos?: 0 | 1 | 2;
}

export const WORKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_DIR = resolve(WORKER_DIR, "..");

export function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']+|["']+$/g, "");
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function loadEnvFiles(): void {
  loadDotEnv(resolve(WORKER_DIR, ".env"));
  loadDotEnv(resolve(REPO_DIR, ".env"));
}

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

export function parseBrands(parsed: unknown, path = "brands.json"): Brand[] {
  if (!Array.isArray(parsed)) throw new Error(`${path} must contain a JSON array of brands`);

  return parsed.map((raw, i): Brand => {
    const b = raw as Partial<Brand>;
    if (typeof b.name !== "string" || b.name === "" || !Array.isArray(b.terms) || b.terms.length === 0) {
      throw new Error(`${path}[${i}]: each brand needs a "name" and a non-empty "terms" array`);
    }
    if (b.maxTypos !== undefined && ![0, 1, 2].includes(b.maxTypos)) {
      throw new Error(`${path}[${i}]: "maxTypos" must be 0, 1 or 2`);
    }
    return {
      name: b.name,
      terms: b.terms.map((t) => t.toLowerCase()),
      ownedDomains: (b.ownedDomains ?? []).map((d) => d.toLowerCase()),
      ignoreTokens: (b.ignoreTokens ?? []).map((t) => t.toLowerCase()),
      ...(b.maxTypos !== undefined ? { maxTypos: b.maxTypos } : {}),
    };
  });
}

export function loadBrands(path: string): Brand[] {
  const full = isAbsolute(path) ? path : resolve(REPO_DIR, path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
  return parseBrands(parsed, path);
}

export function loadConfig(options: { brands?: unknown } = {}) {
  const errors: string[] = [];
  const attempt = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (err) {
      errors.push((err as Error).message);
      return fallback;
    }
  };
  const positiveInt = (name: string, fallback: number): number =>
    attempt(() => {
      const raw = process.env[name];
      if (raw === undefined || raw === "") return fallback;
      const value = /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
      return value;
    }, fallback);
  const choice = (name: string, fallback: string, allowed: [string, string]): boolean => {
    const value = env(name, fallback);
    if (!allowed.includes(value)) errors.push(`${name} must be "${allowed[0]}" or "${allowed[1]}", got "${value}"`);
    return value === allowed[0];
  };

  const config = {
    typesenseUrl: attempt(() => new URL(env("TYPESENSE_URL", "http://localhost:8108")), new URL("http://localhost:8108")),
    typesenseApiKey: env("TYPESENSE_API_KEY", "local-dev-key"),
    retentionHours: positiveInt("RETENTION_HOURS", 1),
    matchIntervalSeconds: positiveInt("MATCH_INTERVAL_SECONDS", 10),
    batchSize: positiveInt("BATCH_SIZE", 2000),
    batchIntervalMs: positiveInt("BATCH_INTERVAL_MS", 2000),
    logListUrl: env("LOG_LIST_URL", "https://www.gstatic.com/ct/log_list/v3/log_list.json"),
    healthAddr: process.env["HEALTH_ADDR"] ?? "",
    ctContact: process.env["CT_CONTACT"] ?? "",
    brandMatching: choice("BRAND_MATCHING", "off", ["on", "off"]),
    ctNamesOnly: choice("CT_LOGS", "names", ["names", "all"]),
    brands: attempt(
      () =>
        options.brands !== undefined
          ? parseBrands(options.brands)
          : loadBrands(env("BRANDS_FILE", resolve(WORKER_DIR, "brands.json"))),
      [] as Brand[],
    ),
    webHost: env("WEB_HOST", "127.0.0.1"),
    webPort: positiveInt("WEB_PORT", 3000),
  };
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return config;
}

export type Config = ReturnType<typeof loadConfig>;
