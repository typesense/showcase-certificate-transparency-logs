import { Errors } from "typesense";
import { loadConfig, loadEnvFiles } from "../config.ts";
import { ALERTS_COLLECTION, HOSTS_COLLECTION, type HostDocument } from "../typesense.ts";
import { createClient } from "../web/api.ts";
import { bold, dim, formatTime } from "./format.ts";

loadEnvFiles();
const client = createClient(loadConfig({ brands: [] }));

const hosts = await client
  .collections<HostDocument>(HOSTS_COLLECTION)
  .documents()
  .search({ q: "*", facet_by: "issuer,public_suffix,wildcard", max_facet_values: 8, per_page: 1, sort_by: "indexed_at:asc" });
const alerts = await client
  .collections(ALERTS_COLLECTION)
  .retrieve()
  .catch((err: unknown) => {
    if (err instanceof Errors.ObjectNotFound) return null;
    throw err;
  });
const metrics = (await client.metrics.retrieve()) as unknown as Record<string, string>;

console.log(bold(`${hosts.found.toLocaleString()} hostnames indexed`));
const oldest = hosts.hits?.[0]?.document.indexed_at;
if (oldest) console.log(dim(`oldest indexed ${formatTime(oldest)} UTC`));
console.log(alerts ? bold(`${alerts.num_documents.toLocaleString()} alerts`) : dim("brand matching is off (no ct_alerts collection)"));
for (const facet of hosts.facet_counts ?? []) {
  if (facet.counts.length === 0) continue;
  const counts = facet.counts.map((c) => `${c.value} ${c.count.toLocaleString()}`).join(", ");
  console.log(`${dim(facet.field_name.padEnd(14))} ${counts}`);
}
const mb = (key: string) => (Number(metrics[key] ?? 0) / 1024 / 1024).toFixed(0);
console.log(dim(`typesense memory: active ${mb("typesense_memory_active_bytes")} MB, resident ${mb("typesense_memory_resident_bytes")} MB`));
