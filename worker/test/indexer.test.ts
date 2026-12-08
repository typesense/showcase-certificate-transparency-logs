import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cert } from "../src/ctlog/leaf.ts";
import { Indexer, RecentSet, hostId, type Importer } from "../src/indexer.ts";
import { TypesenseError, type HostDocument, type ImportResult } from "../src/typesense.ts";

class FakeImporter implements Importer {
  busy: number;
  readonly batches: HostDocument[][] = [];

  constructor(busy = 0) {
    this.busy = busy;
  }

  async import(_collection: string, _action: string, docs: string[]): Promise<ImportResult[]> {
    if (this.busy > 0) {
      this.busy--;
      throw new TypesenseError("POST", "/collections/ct_hosts/documents/import", 503, "Not Ready or Lagging");
    }
    this.batches.push(docs.map((d) => JSON.parse(d) as HostDocument));
    return docs.map(() => ({ success: true }));
  }
}

const cert = (...names: string[]): Cert => ({ names, issuer: "Test CA", log: "test", timestamp: 1 });

async function run(client: Importer, batchSize: number, certs: Cert[], options: { shutdownBudgetMs?: number } = {}) {
  const indexer = new Indexer({ client, batchSize, batchIntervalMs: 3_600_000, log: () => {}, ...options });
  indexer.start();
  for (const c of certs) indexer.add(c);
  await indexer.stop();
  return indexer;
}

test("dedupes names, rejects IPs and splits imports into batches", async () => {
  const client = new FakeImporter();
  const indexer = await run(client, 2, [cert("a.example.com", "*.a.example.com", "b.example.com", "c.example.com", "10.0.0.1")]);
  assert.deepEqual(client.batches.map((b) => b.length), [2, 1]);
  assert.equal(indexer.stats.duplicates, 1);
  assert.equal(indexer.stats.rejected, 1);
  assert.equal(indexer.stats.indexed, 3);
  assert.equal(indexer.stats.queued, 0);
  const doc = client.batches[0]![0]!;
  assert.equal(doc.id, hostId("a.example.com"));
  assert.equal(doc.registered_domain, "example.com");
  assert.equal(doc.words, "a.example.com");
  assert.equal(doc.issuer, "Test CA");
  assert.ok(doc.indexed_at > 0);
});

test("the document id is the SHA-1 of the hostname", () => {
  assert.equal(hostId("example.com"), "0caaf24ab1a0c33440c06afe99df986365b0781f");
});

test("a batch Typesense refuses with 503 is kept and retried, not dropped", async () => {
  const client = new FakeImporter(2);
  const indexer = await run(client, 10, [cert("a.example.com", "b.example.com")]);
  assert.equal(indexer.stats.indexed, 2);
  assert.equal(indexer.stats.importErrors, 0);
  assert.equal(client.batches.length, 1);
});

test("RecentSet remembers keys across one rotation", () => {
  const recent = new RecentSet(2);
  assert.equal(recent.seen("a"), false);
  assert.equal(recent.seen("b"), false);
  assert.equal(recent.seen("a"), true);
});

test("shutdown stops retrying within the budget and counts the rest as dropped", async () => {
  const started = Date.now();
  const indexer = await run(new FakeImporter(1_000_000), 10, [cert("a.example.com")], { shutdownBudgetMs: 300 });
  assert.ok(Date.now() - started < 3000, `shutdown took ${Date.now() - started} ms`);
  assert.equal(indexer.stats.dropped, 1);
  assert.equal(indexer.stats.queued, 0);
});

test("names that arrive after an empty tick are still imported", async () => {
  const client = new FakeImporter();
  const indexer = new Indexer({ client, batchSize: 10, batchIntervalMs: 20, log: () => {} });
  indexer.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  indexer.add(cert("a.example.com"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  indexer.add(cert("b.example.com"));
  await indexer.stop();
  assert.equal(indexer.stats.indexed, 2);
  assert.equal(client.batches.length, 2);
});

test("new names are dropped while the import queue is full", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const client: Importer = {
    import: async (_c, _a, docs) => {
      await gate;
      return docs.map(() => ({ success: true }));
    },
  };
  const indexer = new Indexer({ client, batchSize: 1, batchIntervalMs: 3_600_000, maxBatches: 2, log: () => {} });
  indexer.start();
  for (const name of ["a", "b", "c", "d", "e"]) indexer.add(cert(`${name}.example.com`));
  release();
  await indexer.stop();
  assert.equal(indexer.stats.indexed + indexer.stats.dropped, 5);
  assert.equal(indexer.stats.dropped, 3);
  assert.equal(indexer.stats.queued, 0);
});
