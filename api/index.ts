import { loadConfig } from "../worker/src/config.ts";
import { BadRequest, createClient, liveStats, recentNames, searchNames } from "../worker/src/web/api.ts";

const config = loadConfig({ brands: [] });
const client = createClient({ ...config, typesenseApiKey: process.env["TYPESENSE_READ_KEY"] || config.typesenseApiKey });

const CDN_SECONDS: Record<string, number> = { live: 2, recent: 3, search: 30 };

function json(status: number, body: unknown, cdnSeconds = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cdnSeconds
        ? `public, max-age=0, s-maxage=${cdnSeconds}, stale-while-revalidate=${cdnSeconds * 2}`
        : "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") return json(405, { error: "method not allowed" });
    const url = new URL(request.url);
    const route = url.searchParams.get("route") ?? url.pathname.replace(/^\/api\/?/, "");
    url.searchParams.delete("route");
    try {
      switch (route) {
        case "live":
          return json(200, await liveStats(client, config), CDN_SECONDS["live"]);
        case "recent":
          return json(200, await recentNames(client, url.searchParams), CDN_SECONDS["recent"]);
        case "search":
          return json(200, await searchNames(client, url.searchParams), CDN_SECONDS["search"]);
        default:
          return json(404, { error: "not found" });
      }
    } catch (err) {
      if (err instanceof BadRequest) return json(400, { error: err.message });
      console.error(`api/${route} failed:`, err);
      return json(502, { error: "The search service didn't answer. Try again in a moment." });
    }
  },
};
