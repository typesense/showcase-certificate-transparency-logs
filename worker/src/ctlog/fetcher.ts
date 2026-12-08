import http from "node:http";
import https from "node:https";
import { gunzipSync } from "node:zlib";
import { maybeGunzip } from "./leaf.ts";

export const REQUEST_TIMEOUT_MS = 30_000;

export function userAgent(contact: string): string {
  return contact ? `showcase-certificate-transparency-logs (+${contact})` : "showcase-certificate-transparency-logs";
}

export class HttpError extends Error {
  readonly status: number;

  constructor(url: string, status: number) {
    super(`${url}: HTTP ${status}`);
    this.status = status;
  }
}

export class Fetcher {
  readonly userAgent: string;
  readonly #agents = {
    "https:": new https.Agent({ keepAlive: true, maxFreeSockets: 8, scheduling: "lifo" }),
    "http:": new http.Agent({ keepAlive: true, maxFreeSockets: 8, scheduling: "lifo" }),
  };

  constructor(userAgent: string) {
    this.userAgent = userAgent;
  }

  get(url: string, signal?: AbortSignal): Promise<Buffer> {
    const target = new URL(url);
    const secure = target.protocol === "https:";
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return new Promise((resolve, reject) => {
      const req = (secure ? https : http).request(
        target,
        {
          agent: this.#agents[secure ? "https:" : "http:"],
          headers: { "user-agent": this.userAgent, "accept-encoding": "gzip" },
          signal: abort,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new HttpError(url, res.statusCode ?? 0));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            try {
              let body = Buffer.concat(chunks);
              if (res.headers["content-encoding"] === "gzip") body = gunzipSync(body);
              resolve(maybeGunzip(body));
            } catch (err) {
              reject(err as Error);
            }
          });
        },
      );
      req.on("error", (err) => reject(abort.aborted && !signal?.aborted ? new Error(`${url}: timed out`) : err));
      req.end();
    });
  }

  close(): void {
    this.#agents["https:"].destroy();
    this.#agents["http:"].destroy();
  }
}
