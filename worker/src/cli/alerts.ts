import { parseArgs } from "node:util";
import { Errors } from "typesense";
import { loadConfig, loadEnvFiles } from "../config.ts";
import { ALERTS_COLLECTION, type AlertDocument } from "../typesense.ts";
import { createClient } from "../web/api.ts";
import { bold, dim, formatAlert, formatTime } from "./format.ts";

const { values } = parseArgs({
  options: {
    brand: { type: "string" },
    severity: { type: "string" },
    limit: { type: "string", default: "50" },
  },
});

loadEnvFiles();
const client = createClient(loadConfig({ brands: [] }));
const filters: string[] = [];
if (values.brand) filters.push(`brand:=${"`" + values.brand + "`"}`);
if (values.severity) filters.push(`severity:=${values.severity}`);

const result = await client
  .collections<AlertDocument>(ALERTS_COLLECTION)
  .documents()
  .search({
    q: "*",
    filter_by: filters.join(" && "),
    sort_by: "alerted_at:desc",
    facet_by: "brand,severity,match_type,issuer",
    max_facet_values: 10,
    per_page: Math.min(Number(values.limit), 250),
  })
  .catch((err: unknown) => {
    if (!(err instanceof Errors.ObjectNotFound)) throw err;
    console.log(`No ${ALERTS_COLLECTION} collection: brand matching is off. Start the worker with BRAND_MATCHING=on to match names against brands.json.`);
    process.exit(0);
  });

for (const hit of result.hits ?? []) {
  console.log(`${dim(formatTime(hit.document.alerted_at))} ${formatAlert(hit.document)}`);
}
console.log(bold(`\n${result.found} alerts`));
for (const facet of result.facet_counts ?? []) {
  const counts = facet.counts.map((c) => `${c.value} ${c.count}`).join(", ");
  console.log(`${dim(facet.field_name.padEnd(11))} ${counts}`);
}
