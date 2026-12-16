# Certificate Transparency Search

Search the website names on every new HTTPS certificate, live. Powered by
[Typesense](https://typesense.org).

**Live demo:** https://showcase-certificate-transparency-logs.vercel.app

![The search page: a "Last hour only" badge above the search box, and a search for pizza that returns names like hilden-pizza.de in 4 ms](docs/screenshot.png)

Every HTTPS certificate is published in public Certificate Transparency (CT)
logs, over a thousand certificates a second. This project reads those logs as
they grow and indexes each new website name in Typesense within seconds. The
last hour of names stays searchable. That is about 1.1 to 1.4 million names, and
most searches take 40 to 90 ms.

You can search for a word, several words, or a whole domain such as
`typesense.net`. The search forgives typos, finds a word inside a longer word,
and matches look-alike characters, so `paypa1` finds `paypal`.

## How it works

The project has three parts: a worker, a read-only API, and a static page.
Typesense sits between them and holds the last hour of names.

```mermaid
flowchart LR
    logs["CT logs<br/>trusted logs from Chrome's list"]
    browser(["Browser"])

    subgraph vercel["Vercel"]
        worker["Worker<br/>worker/<br/>Vercel daemon"]
        api["Read-only API<br/>api/index.ts<br/>Vercel Function"]
        page["Search page<br/>public/<br/>Vercel CDN"]
    end

    typesense[("Typesense Cloud<br/>ct_hosts: names from the last hour<br/>ct_stats: live counters")]

    logs -- "new names over HTTPS" --> worker
    worker -- "import names in batches,<br/>delete names after 1 hour,<br/>write counters every 5 s" --> typesense
    api -- "search with the<br/>search-only key" --> typesense
    browser -- "/api/search, /api/recent, /api/live" --> api
    browser -- "HTML, CSS, JS" --> page
```

### The worker reads the logs and indexes names

The worker is a Node.js process written in TypeScript. It loads Chrome's list
of trusted CT logs and follows each log from its current end. By default it
reads only *names tiles*. A names tile is a compact feed that some logs publish
with only the names on each certificate.

For each new name, the worker does these things:

1. It drops IP addresses and names that aren't public, and it skips names it
   has already seen.
2. It finds the registered domain. The worker knows about hosting platforms, so
   `my-app-83c.pages.dev` is its own domain and not part of `pages.dev`.
3. It builds a *skeleton* of the name for look-alike matching. The skeleton
   decodes internationalized names, maps look-alike Cyrillic and Greek letters
   to Latin, and maps `0` to `o`, `1` to `l`, and `rn` to `m`.
4. It imports the names into the `ct_hosts` collection in batches. Typesense
   splits each name into words on `.`, `-`, and `_`.

Every minute, the worker deletes names older than `RETENTION_HOURS` (default
1). Every 5 seconds, it writes live counters to the `ct_stats` collection.

### A search runs up to four Typesense queries at once

The API turns the search box text into words. `https://typesense.net/`,
`*.typesense.net`, and `typesense net` all become the words `typesense` and
`net`. The API then runs these queries in parallel:

| Query | Finds | Would find, for `pizza` |
|---|---|---|
| Exact | The words in order, as whole words of the name | `pizza-kert.hu` |
| Look-alike | Names that match the skeleton but don't contain the real word | `p1zza.shop` |
| Inside a word | The word inside a longer word | `mypizzaplace.com` |
| Close spelling | Names with a typo or a longer last word | `piza.de` |

The look-alike query leaves out real matches with the filter `words:! pizza`.
The page lists exact matches first, then look-alikes, then matches inside a
word, then close spellings. Inside each group, a match in the registered domain
comes before a match in a subdomain, and newer names come first.

Words with 2 letters, such as `ai`, run only the exact query. Words with 3
letters skip the inside-a-word query, because a short word is inside too many
names to be useful.

### The page shows three things

- **Search:** results appear as you type, with the search time that Typesense
  reports. **See the Typesense query** shows the exact queries.
- **Just issued:** the newest names from the last 10 minutes. You can filter
  them by domain ending, with Typesense facets, or show only wildcard
  certificates.
- **Live numbers:** certificates read per second, names searchable, and logs
  followed.

Anyone can request a certificate for any name, so the page treats every name as
untrusted. It shows names as text and never links to them. It links to a crt.sh
lookup for each name instead. The page sends a strict Content Security Policy,
and the Typesense key never reaches the browser.

## Run it on your machine

You need Docker and Node.js 26.

1. Copy the example settings:

   ```sh
   cp .env.example .env
   ```

2. In `.env`, set `CT_CONTACT` to your email address or a URL. The worker sends
   it in its User-Agent. Some log operators rate-limit clients without a
   contact, so those logs fall behind.
3. If port 8108 is in use, change `TYPESENSE_PORT` and `TYPESENSE_URL` in
   `.env`.
4. Start Typesense and the worker:

   ```sh
   docker compose up -d
   ```

5. Install the dependencies and start the page:

   ```sh
   npm install
   npm run web
   ```

6. Open http://localhost:3000. Names start to appear within a minute.

To run the worker without Docker, use `npm run worker`. It reads `.env` from
the repository root.

## Known limits

- **Wildcard and shared certificates hide names.** A certificate for
  `*.example.com`, or a CDN's shared certificate, doesn't show the subdomain that
  is in use.
- **Names without a certificate don't appear.** CT logs contain only names that
  get a certificate.
- **The default mode misses some certificates.** The worker doesn't read logs
  that lack names tiles, so it misses an estimated 15 to 20% of certificates.
  Set `CT_LOGS=all` for full coverage at about 40 times the bandwidth.
- **The look-alike map is small.** It covers a subset of Unicode's confusable
  characters.
- **There is no backfill.** The worker indexes only certificates that are
  logged while it runs.
