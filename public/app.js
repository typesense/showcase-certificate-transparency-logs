const $ = (selector) => document.querySelector(selector);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2).toLowerCase(), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const number = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ago(unixSeconds) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - unixSeconds));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

function timeEl(unixSeconds) {
  return h("time", { "data-ts": unixSeconds, title: fullTime.format(unixSeconds * 1000), text: ago(unixSeconds) });
}

setInterval(() => {
  for (const el of document.querySelectorAll("time[data-ts]")) el.textContent = ago(Number(el.dataset.ts));
}, 15_000);

async function api(path, params = new URLSearchParams(), signal) {
  const response = await fetch(`${path}?${params}`, { signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `${response.status} ${response.statusText}`);
  return body;
}

const tooltip = $("#tooltip");
let tipOwner = null;

function showTip(el) {
  const text = el.dataset.tip;
  if (!text) return;
  tipOwner = el;
  tooltip.textContent = text;
  tooltip.hidden = false;
  const r = el.getBoundingClientRect();
  const t = tooltip.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 8);
  const above = r.top - t.height - 10;
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${above > 8 ? above : r.bottom + 10}px`;
}

function hideTip() {
  tipOwner = null;
  tooltip.hidden = true;
}

document.addEventListener("pointerover", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el && el !== tipOwner) showTip(el);
  else if (!el && tipOwner) hideTip();
});
document.addEventListener("focusin", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el) showTip(el);
});
document.addEventListener("focusout", hideTip);
document.addEventListener("click", (e) => {
  const el = e.target.closest?.("button.tip");
  if (!el) return hideTip();
  e.preventDefault();
  if (tipOwner === el) hideTip();
  else showTip(el);
});
addEventListener("scroll", () => tipOwner && showTip(tipOwner), { passive: true });

const HOW_IT_MATCHED = {
  exact: "Exact word",
  homoglyph: "Look-alike characters",
  embedded: "Inside a longer word",
  typo: "Close spelling",
};

const MATCH_TIPS = {
  exact: "The name contains exactly what you typed, as whole words between dots or hyphens.",
  homoglyph: "Matches once look-alike characters are treated as the same letter, such as 0 and o, 1 and l, or a Cyrillic а and a Latin a.",
  embedded: "Your word appears inside a longer word. Typesense's infix search finds these.",
  typo: "One or two letters differ. Typesense's typo tolerance finds these.",
};

function inspectLink(hostname) {
  return h("a", {
    class: "inspect-icon",
    href: `https://crt.sh/?q=${encodeURIComponent(hostname)}`,
    target: "_blank",
    rel: "noopener noreferrer",
    "aria-label": `See the certificates for ${hostname} on crt.sh`,
    "data-tip": "See this name's certificates on crt.sh, a public certificate search. We never link to the site itself.",
    text: "↗",
  });
}

function realName(view) {
  return view.punycode
    ? h(
        "div",
        { class: "real-name" },
        `Stored as ${view.punycode}`,
        h("button", {
          type: "button",
          class: "tip",
          "aria-label": "Why there are two names",
          "data-tip": "Names with non-Latin letters are stored in this encoded form. Above is how a browser displays them.",
          text: "i",
        }),
      )
    : null;
}

const MIN_LETTERS = 2;
const PANEL_ROWS = 6;
const state = { hosts: 0, retentionText: "hour" };
const search = { seq: 0, controller: null, timer: 0, showAll: false, data: null, demo: false };

function resultRow(view) {
  return h(
    "li",
    { class: "prow" },
    h(
      "div",
      {},
      h("div", { class: "host" }, view.segments.map((s) => (s.hit ? h("mark", { text: s.text }) : s.text))),
      h(
        "div",
        { class: "why" },
        h("span", { class: "match", "data-tip": MATCH_TIPS[view.match_type], tabindex: "0", text: HOW_IT_MATCHED[view.match_type] ?? "Match" }),
        " · ",
        timeEl(view.seen_at),
      ),
      realName(view),
    ),
    h("div", { class: "prow-side" }, inspectLink(view.hostname)),
  );
}

function formatMs(ms) {
  return ms < 1 ? "under 1 ms" : `${number.format(ms)} ms`;
}

function setSpeed(text) {
  const el = $("#speed");
  el.hidden = !text;
  el.textContent = text;
}

function noMatches(term) {
  const link = (href, text) => h("a", { href, target: "_blank", rel: "noopener noreferrer", text });
  const older = term.includes(".")
    ? [link(`https://crt.sh/?q=${encodeURIComponent(term)}`, `Look up ${term} on crt.sh ↗`), " to see its older certificates."]
    : [link("https://crt.sh/", "crt.sh ↗"), " searches every certificate ever logged."];
  return [
    h("strong", { text: `No certificate issued in the last ${state.retentionText} has a name matching “${term}”.` }),
    "Older certificates aren't searchable here. ",
    ...older,
  ];
}

function renderPanel() {
  const data = search.data;
  const n = data.results.length;
  const panel = $("#panel");
  panel.hidden = false;
  panel.classList.toggle("is-all", search.showAll);
  const shown = search.showAll ? data.results : data.results.slice(0, PANEL_ROWS);
  $("#panel-list").replaceChildren(...shown.map(resultRow));
  const empty = $("#panel-empty");
  empty.hidden = n > 0;
  if (n === 0) empty.replaceChildren(...noMatches(data.term));
  const all = $("#panel-all");
  all.hidden = n <= PANEL_ROWS;
  all.textContent = search.showAll ? "Show fewer" : "Show more";
  const found = data.found ?? n;
  $("#panel-summary").textContent = `${number.format(found)} ${found === 1 ? "match" : "matches"} among ${compact.format(state.hosts)} names from the last ${state.retentionText}`;
  $("#panel-query").textContent = JSON.stringify(data.queries, null, 2);
  if (tipOwner && !tipOwner.isConnected) hideTip();
}

async function runSearch(term) {
  const seq = ++search.seq;
  search.controller?.abort();
  search.controller = new AbortController();
  let data;
  try {
    data = await api("/api/search", new URLSearchParams({ term }), search.controller.signal);
  } catch (err) {
    if (err.name === "AbortError" || seq !== search.seq) return;
    setSpeed("");
    $("#panel").hidden = false;
    $("#panel-list").replaceChildren();
    $("#panel-empty").hidden = false;
    $("#panel-empty").textContent = err.message;
    return;
  }
  if (seq !== search.seq) return;
  search.data = data;
  setSpeed(formatMs(data.searchTimeMs));
  renderPanel();
}

function onQuery(delay) {
  const term = $("#q").value.trim().toLowerCase();
  clearTimeout(search.timer);
  for (const b of document.querySelectorAll("#try button")) b.setAttribute("aria-pressed", String(b.textContent === term));
  if (term.replace(/[^\p{L}\p{M}\p{N}]/gu, "").length < MIN_LETTERS) {
    search.seq++;
    search.controller?.abort();
    setSpeed("");
    $("#panel").hidden = true;
    return;
  }
  search.showAll = false;
  search.timer = setTimeout(() => runSearch(term), delay);
}

$("#q").addEventListener("input", () => {
  search.demo = false;
  onQuery(60);
});
$("#q").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("#q").value = "";
    onQuery(0);
  }
});
$("#q").addEventListener("focus", () => {
  if (!search.demo) return;
  search.demo = false;
  $("#q").select();
});
$("#search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  onQuery(0);
});
$("#panel-all").addEventListener("click", () => {
  search.showAll = !search.showAll;
  renderPanel();
});
$("#panel-query-toggle").addEventListener("click", (e) => {
  const pre = $("#panel-query");
  pre.hidden = !pre.hidden;
  e.currentTarget.setAttribute("aria-expanded", String(!pre.hidden));
  e.currentTarget.textContent = pre.hidden ? "See the Typesense query" : "Hide the query";
});

async function startDemo(word = "pizza") {
  const input = $("#q");
  if (input.value) return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    input.value = word;
    onQuery(0);
    return;
  }
  search.demo = true;
  await sleep(700);
  for (let i = 1; i <= word.length && search.demo; i++) {
    input.value = word.slice(0, i);
    onQuery(0);
    await sleep(180);
  }
  search.demo = false;
}

const TRY_WORDS = ["pizza", "cloud", "studio", "solar", "garden", "coffee", "travel"];
$("#try").replaceChildren(
  h("span", { text: "Try" }),
  ...TRY_WORDS.map((word) =>
    h("button", {
      type: "button",
      text: word,
      "aria-pressed": "false",
      onclick: () => {
        search.demo = false;
        $("#q").value = word;
        onQuery(0);
      },
    }),
  ),
);

const FEED_ROWS = 12;
const feed = { suffix: "", wildcardOnly: false, request: 0, known: new Set() };

function feedRow(view, isNew) {
  return h(
    "li",
    { class: `frow${isNew ? " is-new" : ""}` },
    h(
      "div",
      {},
      h("div", { class: "host", text: view.display }),
      h(
        "div",
        { class: "meta" },
        view.wildcard ? h("span", { class: "badge", text: "wildcard" }) : null,
        h("span", { text: `.${view.public_suffix}` }),
        " · ",
        h("span", { text: view.ct_log }),
        " · ",
        timeEl(view.seen_at),
      ),
      realName(view),
    ),
    inspectLink(view.hostname),
  );
}

function renderSuffixChips(values, total) {
  const chip = (value, label, count) =>
    h(
      "button",
      {
        type: "button",
        class: "chip",
        "aria-pressed": String(feed.suffix === value),
        onclick: () => {
          feed.suffix = value;
          feed.known.clear();
          loadFeed();
        },
      },
      label,
      count === undefined ? null : h("span", { class: "count", text: compact.format(count) }),
    );
  const shown = values.map((v) => v.value);
  if (feed.suffix && !shown.includes(feed.suffix)) shown.push(feed.suffix);
  $("#suffix-chips").replaceChildren(
    chip("", "All endings", total),
    ...shown.map((s) => chip(s, `.${s}`, values.find((v) => v.value === s)?.count ?? 0)),
  );
}

async function loadFeed() {
  const request = ++feed.request;
  const params = new URLSearchParams({ limit: String(FEED_ROWS) });
  if (feed.suffix) params.set("suffix", feed.suffix);
  if (feed.wildcardOnly) params.set("wildcard", "true");
  let data;
  try {
    data = await api("/api/recent", params);
  } catch (err) {
    if (request !== feed.request) return;
    $("#feed-empty").textContent = `Couldn't load new names (${err.message})`;
    $("#feed-empty").hidden = false;
    return;
  }
  if (request !== feed.request) return;
  renderSuffixChips(data.facets.public_suffix ?? [], feed.suffix ? undefined : data.found);
  const mark = feed.known.size > 0;
  $("#feed").replaceChildren(...data.names.map((n) => feedRow(n, mark && !feed.known.has(n.hostname))));
  for (const n of data.names) feed.known.add(n.hostname);
  if (feed.known.size > 2000) feed.known = new Set(data.names.map((n) => n.hostname));
  if (tipOwner && !tipOwner.isConnected) hideTip();
  $("#feed-empty").hidden = data.names.length > 0;
  $("#feed-empty").textContent = "No names match these filters yet.";
  $("#feed-sub").textContent = `The newest of ${number.format(data.found)} names${feed.suffix ? ` ending in .${feed.suffix}` : ""} from the last ${data.windowMinutes} minutes`;
}

$("#wildcard-only").addEventListener("change", (e) => {
  feed.wildcardOnly = e.target.checked;
  feed.known.clear();
  loadFeed();
});

async function loadLive() {
  let live;
  try {
    live = await api("/api/live");
  } catch {
    setStatus("paused", "Can't reach the server");
    return;
  }
  state.hosts = live.hosts;
  state.retentionText = live.retentionHours === 1 ? "hour" : `${live.retentionHours} hours`;
  for (const el of document.querySelectorAll(".retention")) el.textContent = live.retentionHours === 1 ? "an hour" : state.retentionText;
  $("#s-hosts").textContent = compact.format(live.hosts);
  $("#s-hosts-label").textContent = `Website names from the last ${state.retentionText}`;
  $("#window-label").textContent = `Last ${state.retentionText} only`;
  if (live.pipeline) {
    $("#s-rate").textContent = number.format(live.pipeline.certsPerSecond);
    $("#s-logs").textContent = number.format(live.pipeline.logsActive);
    setStatus("live", `Live · reading ${live.pipeline.logsActive} certificate logs`);
  } else {
    $("#s-rate").textContent = "0";
    $("#s-logs").textContent = "0";
    setStatus("paused", "Paused · showing saved names");
  }
}

function setStatus(stateName, text) {
  $("#status").dataset.state = stateName;
  $("#status-text").textContent = text;
}

loadLive().then(() => startDemo());
loadFeed();
setInterval(() => {
  if (!document.hidden) loadLive();
}, 3000);
setInterval(() => {
  if (!document.hidden && scrollY < 1600) loadFeed();
}, 3000);
