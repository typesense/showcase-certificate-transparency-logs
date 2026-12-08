import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Client } from "typesense";
import type { Config } from "../config.ts";
import { BadRequest, liveStats, recentNames, searchNames } from "./api.ts";

const PUBLIC_DIR = new URL("../../../public/", import.meta.url);
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/typesense-logo-dark.svg": { file: "typesense-logo-dark.svg", type: "image/svg+xml" },
  "/favicon.png": { file: "favicon.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
};

export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface WebServerOptions {
  client: Client;
  config: Pick<Config, "retentionHours">;
  host: string;
  port: number;
  log?: (message: string) => void;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export function startWebServer({ client, config, host, port, log = console.log }: WebServerOptions): Promise<Server> {
  const checkHost = LOOPBACK_HOSTS.has(host);

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (checkHost) {
      const requested = req.headers.host ? new URL(`http://${req.headers.host}`).hostname : "";
      if (!LOOPBACK_HOSTS.has(requested)) return sendJson(res, 403, { error: "unexpected Host header" });
    }
    if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });

    const asset = STATIC_FILES[url.pathname];
    if (asset) {
      const body = await readFile(new URL(asset.file, PUBLIC_DIR));
      res.writeHead(200, { ...SECURITY_HEADERS, "content-type": asset.type, "cache-control": "no-cache" });
      return res.end(req.method === "HEAD" ? undefined : body);
    }

    switch (url.pathname) {
      case "/api/search":
        return sendJson(res, 200, await searchNames(client, url.searchParams));
      case "/api/recent":
        return sendJson(res, 200, await recentNames(client, url.searchParams));
      case "/api/live":
        return sendJson(res, 200, await liveStats(client, config));
      default:
        return sendJson(res, 404, { error: "not found" });
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      log(`web: ${req.method} ${req.url} failed: ${err.message}`);
      if (!res.headersSent) sendJson(res, 502, { error: `Typesense request failed: ${err.message}` });
      else res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

export function stopWebServer(server: Server): void {
  server.close();
  server.closeAllConnections();
}
