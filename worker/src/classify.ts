import type { Brand } from "./config.ts";
import { skeletonize, toUnicode, wordSpans, wordsOf } from "./normalize.ts";
import type { MatchType, Severity } from "./typesense.ts";

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const row = d[i]!;
      const prev = d[i - 1]!;
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[rows - 1]![cols - 1]!;
}

export function maxTyposFor(brand: Brand, term: string): number {
  return brand.maxTypos ?? (term.length < 9 ? 1 : 2);
}

export interface Classification {
  matchType: MatchType;
  severity: Severity;
  matchedToken: string;
  from: number;
  to: number;
}

export interface CandidateHost {
  hostname: string;
  skeleton: string;
  registered_domain: string;
  public_suffix: string;
}

function isOwned(brand: Brand, hostname: string): boolean {
  return brand.ownedDomains.some((d) => hostname === d || hostname.endsWith(`.${d}`));
}

function runsSpelling(words: string[], target: string, usable: boolean[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (let from = 0; from < words.length; from++) {
    let joined = "";
    for (let to = from; to < words.length && usable[to]; to++) {
      joined += words[to];
      if (!target.startsWith(joined)) break;
      if (joined === target) {
        runs.push([from, to]);
        break;
      }
    }
  }
  return runs;
}

export function classifyMatch(brand: Brand, term: string, host: CandidateHost): Classification | null {
  if (isOwned(brand, host.hostname)) return null;
  const query = wordsOf(term.toLowerCase().normalize("NFC"));
  if (query.length === 0) return null;
  const skelQuery = query.map(skeletonize);
  const joined = query.join("");
  const skelJoined = skelQuery.join("");

  const spans = wordSpans(toUnicode(host.hostname));
  const words = spans.map((s) => s.word);
  const skel = wordsOf(host.skeleton);
  if (skel.length !== words.length) return null;

  const ignored = brand.ignoreTokens ?? [];
  const usable = words.map((w, i) => !ignored.some((x) => w.includes(x) || skel[i]!.includes(skeletonize(x))));

  const suffixWords = wordsOf(toUnicode(host.public_suffix)).length;
  const labelEnd = words.length - suffixWords - 1;
  const labelStart = labelEnd - (wordsOf(toUnicode(host.registered_domain)).length - suffixWords) + 1;
  const inLabel = ([from, to]: [number, number]) => from <= labelEnd && to >= labelStart;
  const pick = (runs: Array<[number, number]>) => runs.find(inLabel) ?? runs[0];
  const result = (matchType: MatchType, severity: Severity, [from, to]: [number, number]): Classification => ({
    matchType,
    severity,
    matchedToken: toUnicode(host.hostname).slice(spans[from]!.start, spans[to]!.end),
    from,
    to,
  });

  const exact = pick(runsSpelling(words, joined, usable));
  if (exact) return result("exact", inLabel(exact) ? "high" : "medium", exact);

  const homoglyph = pick(runsSpelling(skel, skelJoined, usable));
  if (homoglyph) return result("homoglyph", "high", homoglyph);

  const embedded: Array<[number, number]> = [];
  for (let i = 0; i < skel.length; i++) {
    if (usable[i] && skel[i]!.includes(skelJoined)) embedded.push([i, i]);
  }
  const n = skelQuery.length;
  for (let i = 0; n > 1 && i + n <= skel.length; i++) {
    const window = skel.slice(i, i + n);
    if (
      usable.slice(i, i + n).every(Boolean) &&
      window[0]!.endsWith(skelQuery[0]!) &&
      window[n - 1]!.startsWith(skelQuery[n - 1]!) &&
      window.slice(1, -1).every((w, k) => w === skelQuery[k + 1])
    ) {
      embedded.push([i, i + n - 1]);
    }
  }
  const inside = pick(embedded);
  if (inside) return result("embedded", inLabel(inside) ? "high" : "medium", inside);

  const budget = maxTyposFor(brand, joined);
  const last = skelQuery[n - 1]!;
  let best: { run: [number, number]; distance: number } | undefined;
  for (let i = 0; i + n <= skel.length; i++) {
    if (!usable.slice(i, i + n).every(Boolean)) continue;
    let distance = 0;
    for (let k = 0; k < n - 1; k++) distance += editDistance(skelQuery[k]!, skel[i + k]!);
    const token = skel[i + n - 1]!;
    const candidates = [token, token.slice(0, last.length), token.slice(0, last.length + 1)];
    if (last.length > 4) candidates.push(token.slice(0, last.length - 1));
    const tail = Math.min(...candidates.filter((c) => c.length >= 3).map((c) => editDistance(last, c)));
    distance += tail;
    if (distance <= budget && (!best || distance < best.distance)) best = { run: [i, i + n - 1], distance };
  }
  if (!best || best.distance === 0) return null;

  const severity: Severity = inLabel(best.run) && best.distance === 1 ? "medium" : "low";
  return result("typo", severity, best.run);
}
