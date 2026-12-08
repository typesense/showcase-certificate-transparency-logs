import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { TypesenseClient, isStatus } from "../src/typesense.ts";

async function serve(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("waitHealthy waits while Typesense is loading, then returns", async () => {
  let calls = 0;
  const { url, close } = await serve((_req, _body, res) => {
    calls++;
    const ready = calls >= 3;
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok: ready }));
  });
  const messages: string[] = [];
  await new TypesenseClient(url, "key").waitHealthy({ log: (m) => messages.push(m) });
  await close();
  assert.equal(calls, 3);
  assert.match(messages[0] ?? "", /still loading/);
});

test("waitHealthy gives up with a hint when nothing is listening", async () => {
  await assert.rejects(new TypesenseClient("http://127.0.0.1:9", "key").waitHealthy({ timeoutMs: 0, log: () => {} }), /not reachable.*docker compose up -d/);
});

test("ensureCollection adds missing fields to an existing collection with a PATCH", async () => {
  const patched: string[] = [];
  const { url, close } = await serve((req, body, res) => {
    if (req.method === "GET") return res.end(`{"name":"ct_hosts","fields":[{"name":"hostname"},{"name":"skeleton"}]}`);
    if (req.method === "PATCH") {
      assert.equal(req.url, "/collections/ct_hosts");
      for (const f of (JSON.parse(body) as { fields: Array<{ name: string }> }).fields) patched.push(f.name);
      return res.end("{}");
    }
    res.writeHead(500).end(`unexpected ${req.method} ${req.url}`);
  });
  const created = await new TypesenseClient(url, "key").ensureCollection({
    name: "ct_hosts",
    fields: [
      { name: "hostname", type: "string" },
      { name: "words", type: "string", optional: true },
      { name: "skeleton", type: "string" },
    ],
  });
  await close();
  assert.equal(created, false);
  assert.deepEqual(patched, ["words"]);
});

test("ensureCollection creates a collection that doesn't exist", async () => {
  const requests: string[] = [];
  const { url, close } = await serve((req, body, res) => {
    requests.push(`${req.method} ${req.url} ${body ? (JSON.parse(body) as { name: string }).name : ""}`.trim());
    if (req.method === "GET") return res.writeHead(404).end(`{"message":"Not Found"}`);
    res.writeHead(201).end("{}");
  });
  const created = await new TypesenseClient(url, "key").ensureCollection({ name: "ct_stats", fields: [{ name: ".*", type: "auto" }] });
  await close();
  assert.equal(created, true);
  assert.deepEqual(requests, ["GET /collections/ct_stats", "POST /collections ct_stats"]);
});

test("import sends JSON lines as an upsert and reads one result per line", async () => {
  let seen = "";
  const { url, close } = await serve((req, body, res) => {
    seen = `${req.method} ${req.url} ${req.headers["x-typesense-api-key"]}\n${body}`;
    res.end(`{"success":true}\n{"success":false,"error":"bad","code":400}\n`);
  });
  const results = await new TypesenseClient(url, "key").import("ct_hosts", "upsert", ['{"id":"1"}', '{"id":"2"}']);
  await close();
  assert.equal(seen, `POST /collections/ct_hosts/documents/import?action=upsert key\n{"id":"1"}\n{"id":"2"}`);
  assert.deepEqual(results, [{ success: true }, { success: false, error: "bad", code: 400 }]);
});

test("deleteByFilter sends the filter and returns the number deleted", async () => {
  let seen = "";
  const { url, close } = await serve((req, _body, res) => {
    seen = `${req.method} ${decodeURIComponent(req.url ?? "")}`;
    res.end(`{"num_deleted":42}`);
  });
  const n = await new TypesenseClient(url, "key").deleteByFilter("ct_hosts", "indexed_at:<100");
  await close();
  assert.equal(n, 42);
  assert.equal(seen, "DELETE /collections/ct_hosts/documents?filter_by=indexed_at:<100");
});

test("HTTP errors carry the status", async () => {
  const { url, close } = await serve((_req, _body, res) => res.writeHead(503).end("Not Ready or Lagging"));
  const err = await new TypesenseClient(url, "key").upsert("ct_stats", { id: "pipeline" }).catch((e: unknown) => e);
  await close();
  assert.ok(isStatus(err, 503));
  assert.match((err as Error).message, /HTTP 503: Not Ready or Lagging/);
});
