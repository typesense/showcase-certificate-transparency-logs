import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Fetcher, userAgent } from "../src/ctlog/fetcher.ts";
import { PRECERT_ENTRY, extract, parseMerkleTreeLeaf, parseNamesTile, parseTile, toCert, type Cert } from "../src/ctlog/leaf.ts";
import { selectLogs, type LogListJson } from "../src/ctlog/loglist.ts";
import { TILE_WIDTH, Tailer, newLogStats, tilePath } from "../src/ctlog/tailer.ts";
import { header, testCert, tileLeafPrecert, tileLeafX509, u16, u24 } from "./certs.ts";

test("parseTile reads both entry types", () => {
  const a = testCert(["paypa1-login.com", "www.paypa1-login.com"], "Test CA", "paypa1-login.com");
  const b = testCert(["*.example.org"], "Other CA", "");
  const { entries, error } = parseTile(Buffer.concat([tileLeafX509(a, 1_700_000_000_123), tileLeafPrecert(b, 1_700_000_001_000)]));
  assert.equal(error, undefined);
  assert.equal(entries.length, 2);
  assert.deepEqual(toCert(entries[0]!, "log A"), {
    names: ["paypa1-login.com", "www.paypa1-login.com"],
    issuer: "Test CA",
    log: "log A",
    timestamp: 1_700_000_000,
  });
  assert.equal(entries[1]!.isPrecert, true);
  const precert = toCert(entries[1]!, "log A");
  assert.deepEqual(precert.names, ["*.example.org"]);
  assert.equal(precert.issuer, "Other CA");
});

test("the subject common name is added when it isn't a SAN", () => {
  const c = testCert(["a.example.com"], "CA", "b.example.com");
  assert.deepEqual(extract(c.tbs).names, ["a.example.com", "b.example.com"]);
});

test("parseMerkleTreeLeaf reads an RFC 6962 precertificate leaf", () => {
  const c = testCert(["securepaypal.net"], "CA", "");
  const leaf = Buffer.concat([Buffer.from([0, 0]), header(1_700_000_000_000, PRECERT_ENTRY), Buffer.alloc(32), u24(c.tbs), u16(Buffer.alloc(0))]);
  const cert = toCert(parseMerkleTreeLeaf(leaf), "x");
  assert.deepEqual(cert.names, ["securepaypal.net"]);
  assert.equal(cert.timestamp, 1_700_000_000);
});

test("a truncated tile is an error", () => {
  const tile = tileLeafX509(testCert(["a.example.com"], "CA", ""), 1);
  assert.ok(parseTile(tile.subarray(0, tile.length - 5)).error);
});

test("tilePath splits the index into groups of three digits", () => {
  const cases: Record<number, string> = { 0: "000", 7: "007", 1234: "x001/234", 1234067: "x001/x234/067", 6660925: "x006/x660/925" };
  for (const [index, want] of Object.entries(cases)) assert.equal(tilePath(Number(index)), want);
});

test("selectLogs keeps usable and qualified logs whose interval hasn't ended", () => {
  const list: LogListJson = {
    operators: [
      {
        name: "Op",
        logs: [
          {
            description: "rfc usable",
            log_id: "a",
            url: "https://a.example/",
            state: { usable: {} },
            temporal_interval: { start_inclusive: "2026-07-01T00:00:00Z", end_exclusive: "2027-01-01T00:00:00Z" },
          },
          {
            description: "rfc expired",
            log_id: "b",
            url: "https://b.example/",
            state: { usable: {} },
            temporal_interval: { start_inclusive: "2026-01-01T00:00:00Z", end_exclusive: "2026-07-01T00:00:00Z" },
          },
          { description: "rfc retired", log_id: "c", url: "https://c.example/", state: { retired: {} } },
        ],
        tiled_logs: [{ description: "tiled qualified", log_id: "d", monitoring_url: "https://d.example/2027h1", state: { qualified: {} } }],
      },
    ],
  };
  assert.deepEqual(selectLogs(list, new Date("2026-12-08T00:00:00Z")), [
    { id: "a", name: "rfc usable", kind: "rfc6962", url: "https://a.example/" },
    { id: "d", name: "tiled qualified", kind: "static-ct-api", url: "https://d.example/2027h1/" },
  ]);
});

test("parseNamesTile reads names and adds the common name", () => {
  const tile = [
    `{"Timestamp":1796716607863,"Subject":{"CommonName":"paypa1-login.com"},"DNS":["paypa1-login.com","www.paypa1-login.com"]}`,
    `{"Timestamp":1796716608862,"DNS":["*.example.org"]}`,
    `{"Timestamp":1796716608900,"Subject":{"CommonName":"cn-only.example.net"},"DNS":[]}`,
    "",
  ].join("\n");
  const { certs, error } = parseNamesTile(Buffer.from(tile), "log A");
  assert.equal(error, undefined);
  assert.equal(certs.length, 3);
  assert.deepEqual(certs[0], { names: ["paypa1-login.com", "www.paypa1-login.com"], issuer: "", log: "log A", timestamp: 1796716607 });
  assert.deepEqual(certs[2]!.names, ["cn-only.example.net"]);
});

test("the fetcher sends the contact in the User-Agent and unzips tiles", async () => {
  let agent = "";
  const { url, close } = await serve((req, res) => {
    agent = req.headers["user-agent"] ?? "";
    res.end(gzipSync("hello"));
  });
  const fetcher = new Fetcher(userAgent("ops@example.org"));
  assert.equal((await fetcher.get(`${url}x`)).toString(), "hello");
  assert.equal(agent, "showcase-certificate-transparency-logs (+ops@example.org)");
  fetcher.close();
  await close();
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return;
    await delay(10);
  }
}

async function tailTiles(names: boolean, tile: Buffer) {
  let size = TILE_WIDTH;
  const requests: string[] = [];
  const { url, close } = await serve((req, res) => {
    const path = req.url ?? "";
    requests.push(path);
    if (path === "/checkpoint") return res.end(`example.org/log\n${size}\nroot\n`);
    if (path.startsWith(names ? "/tile/names/" : "/tile/data/")) return res.end(tile);
    res.writeHead(404).end();
  });
  const out: Cert[] = [];
  const fetcher = new Fetcher(userAgent(""));
  const controller = new AbortController();
  const tailer = new Tailer({
    info: { id: "x", name: "fake", kind: "static-ct-api", url },
    fetcher,
    emit: (c) => out.push(c),
    stats: newLogStats(),
    pollMs: 20,
    log: () => {},
    names,
  });
  const running = tailer.run(controller.signal);
  await delay(100);
  assert.equal(out.length, 0, "emitted entries that existed before start");
  size = 2 * TILE_WIDTH;
  await waitFor(() => out.length >= TILE_WIDTH, 2000);
  await delay(100);
  controller.abort();
  await running;
  fetcher.close();
  await close();
  return { out, requests };
}

test("the tiled tailer starts at the log's end and reads new data tiles", async () => {
  const c = testCert(["new.example.com"], "CA", "");
  const tile = Buffer.concat(Array.from({ length: TILE_WIDTH }, () => tileLeafPrecert(c, 1)));
  const { out } = await tailTiles(false, tile);
  assert.equal(out.length, TILE_WIDTH);
});

test("in names mode the tailer reads names tiles and never data tiles", async () => {
  const tile = Buffer.from(`{"Timestamp":1796716607863,"DNS":["new.example.com"]}\n`.repeat(TILE_WIDTH));
  const { out, requests } = await tailTiles(true, tile);
  assert.equal(out.length, TILE_WIDTH);
  assert.equal(requests.filter((r) => r.startsWith("/tile/data/")).length, 0);
  assert.equal(out[0]!.issuer, "");
  assert.equal(out[0]!.names[0], "new.example.com");
});

test("the RFC 6962 tailer learns the get-entries cap and refetches from the right position", async () => {
  const c = testCert(["rfc.example.com"], "CA", "");
  const leaf = Buffer.concat([Buffer.from([0, 0]), header(1_700_000_000_000, PRECERT_ENTRY), Buffer.alloc(32), u24(c.tbs), u16(Buffer.alloc(0))]);
  let size = 1000;
  const fetched: number[] = [];
  const { url, close } = await serve((req, res) => {
    const target = new URL(req.url ?? "", "http://x");
    if (target.pathname === "/ct/v1/get-sth") return res.end(JSON.stringify({ tree_size: size }));
    if (target.pathname === "/ct/v1/get-entries") {
      const start = Number(target.searchParams.get("start"));
      const end = Math.min(Number(target.searchParams.get("end")), start + 99);
      for (let i = start; i <= end; i++) fetched.push(i);
      const entries = Array.from({ length: end - start + 1 }, () => ({ leaf_input: leaf.toString("base64"), extra_data: "" }));
      return res.end(JSON.stringify({ entries }));
    }
    res.writeHead(404).end();
  });
  const out: Cert[] = [];
  const fetcher = new Fetcher(userAgent(""));
  const controller = new AbortController();
  const stats = newLogStats();
  const running = new Tailer({
    info: { id: "r", name: "rfc", kind: "rfc6962", url },
    fetcher,
    emit: (cert) => out.push(cert),
    stats,
    pollMs: 20,
    log: () => {},
  }).run(controller.signal);
  await delay(100);
  size = 1500;
  await waitFor(() => out.length >= 500, 3000);
  await delay(100);
  controller.abort();
  await running;
  fetcher.close();
  await close();
  assert.equal(out.length, 500);
  assert.equal(stats.lag, 0);
  assert.deepEqual([...new Set(fetched)].sort((a, b) => a - b), Array.from({ length: 500 }, (_, i) => 1000 + i));
});
