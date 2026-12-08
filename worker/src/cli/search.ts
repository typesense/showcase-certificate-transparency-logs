import { parseArgs } from "node:util";
import { loadConfig, loadEnvFiles } from "../config.ts";
import { findLookalikes } from "../lookalikes.ts";
import { createClient } from "../web/api.ts";
import { bold, dim } from "./format.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    typos: { type: "string" },
    issuer: { type: "string" },
    hours: { type: "string" },
  },
});

const term = positionals[0]?.toLowerCase();
if (!term) {
  console.error('Usage: npm run search -- <term> [--typos 0|1|2] [--issuer "Let\'s Encrypt"] [--hours 6]');
  process.exit(1);
}

const typos = values.typos === undefined ? undefined : Number(values.typos);
if (typos !== undefined && typos !== 0 && typos !== 1 && typos !== 2) {
  console.error("--typos must be 0, 1 or 2");
  process.exit(1);
}

loadEnvFiles();
const config = loadConfig();
const { results } = await findLookalikes(createClient(config), config.brands, term, {
  ...(typos !== undefined ? { typos } : {}),
  ...(values.issuer ? { issuer: values.issuer } : {}),
  ...(values.hours ? { hours: Number(values.hours) } : {}),
});

for (const { host, match } of results) {
  const unicode = host.hostname_unicode ? dim(` (${host.hostname_unicode})`) : "";
  console.log(`${match.severity.padEnd(6)} ${match.matchType.padEnd(9)} ${host.hostname}${unicode} ${dim(host.issuer)}`);
}
console.log(bold(`\n${results.length} lookalikes for "${term}"`) + dim(` (first 30 per query, owned domains excluded)`));
