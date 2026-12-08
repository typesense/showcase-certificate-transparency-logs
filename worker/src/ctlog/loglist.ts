import type { Fetcher } from "./fetcher.ts";

export type LogKind = "rfc6962" | "static-ct-api";

export interface LogInfo {
  id: string;
  name: string;
  kind: LogKind;
  url: string;
}

interface LogJson {
  description?: string;
  log_id?: string;
  url?: string;
  monitoring_url?: string;
  state?: Record<string, unknown>;
  temporal_interval?: { start_inclusive?: string; end_exclusive?: string };
}

export interface LogListJson {
  operators?: Array<{ name?: string; logs?: LogJson[]; tiled_logs?: LogJson[] }>;
}

export function selectLogs(list: LogListJson, now: Date): LogInfo[] {
  const out: LogInfo[] = [];
  const add = (log: LogJson, kind: LogKind, url: string | undefined) => {
    const state = log.state ?? {};
    if ((!("usable" in state) && !("qualified" in state)) || !url) return;
    if (log.temporal_interval && !(Date.parse(log.temporal_interval.end_exclusive ?? "") > now.getTime())) return;
    out.push({ id: log.log_id ?? "", name: log.description ?? "", kind, url: url.endsWith("/") ? url : `${url}/` });
  };
  for (const op of list.operators ?? []) {
    for (const log of op.logs ?? []) add(log, "rfc6962", log.url);
    for (const log of op.tiled_logs ?? []) add(log, "static-ct-api", log.monitoring_url);
  }
  return out;
}

export async function fetchLogList(fetcher: Fetcher, url: string, signal?: AbortSignal): Promise<LogInfo[]> {
  let body: Buffer;
  try {
    body = await fetcher.get(url, signal);
  } catch (err) {
    throw new Error(`log list: ${(err as Error).message}`);
  }
  let list: LogListJson;
  try {
    list = JSON.parse(body.toString("utf8")) as LogListJson;
  } catch (err) {
    throw new Error(`log list: ${(err as Error).message}`);
  }
  return selectLogs(list, new Date());
}
