import { loadConfig, loadEnvFiles } from "../config.ts";
import { HOSTS_COLLECTION, STATS_COLLECTION, SCHEMAS, TypesenseClient } from "../typesense.ts";
import { createClient } from "../web/api.ts";
import { startWebServer } from "../web/server.ts";

loadEnvFiles();
const config = loadConfig({ brands: [] });
const ts = new TypesenseClient(config.typesenseUrl, config.typesenseApiKey);
await ts.waitHealthy();
for (const schema of SCHEMAS) {
  if (schema.name === HOSTS_COLLECTION || schema.name === STATS_COLLECTION) await ts.ensureCollection(schema);
}
await startWebServer({ client: createClient(config), config, host: config.webHost, port: config.webPort });
console.log(`page and API: http://${config.webHost === "127.0.0.1" ? "localhost" : config.webHost}:${config.webPort}`);
