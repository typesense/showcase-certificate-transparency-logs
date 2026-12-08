import type { Brand } from "./config.ts";
import { skeletonize, tokenize } from "./normalize.ts";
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

export function classifyMatch(brand: Brand, term: string, host: CandidateHost): Classification | null {
  if (isOwned(brand, host.hostname)) return null;

  const ignored = brand.ignoreTokens ?? [];
  const isIgnored = (token: string) => ignored.some((word) => token.includes(word) || token.includes(skeletonize(word)));
  const rawTokens = tokenize(host.hostname).filter((t) => !isIgnored(t));
  const skelTokens = tokenize(host.skeleton).filter((t) => !isIgnored(t));
  const skelTerm = skeletonize(term);

  const label = host.registered_domain.slice(0, -(host.public_suffix.length + 1));
  const labelTokens = new Set(tokenize(label));
  const labelSkelTokens = new Set(tokenize(skeletonize(label)));

  const exact = rawTokens.find((t) => t === term);
  if (exact) {
    return { matchType: "exact", severity: labelTokens.has(exact) ? "high" : "medium", matchedToken: exact };
  }

  const homoglyph = skelTokens.find((t) => t === skelTerm);
  if (homoglyph) return { matchType: "homoglyph", severity: "high", matchedToken: homoglyph };

  const embedded = skelTokens.find((t) => t.includes(skelTerm));
  if (embedded) {
    return { matchType: "embedded", severity: labelSkelTokens.has(embedded) ? "high" : "medium", matchedToken: embedded };
  }

  const budget = maxTyposFor(brand, term);
  let best: { token: string; distance: number } | undefined;
  for (const token of skelTokens) {
    const candidates = [token, token.slice(0, skelTerm.length), token.slice(0, skelTerm.length + 1)];
    if (skelTerm.length > 4) candidates.push(token.slice(0, skelTerm.length - 1));
    for (const candidate of candidates) {
      if (candidate.length < 3) continue;
      const distance = editDistance(skelTerm, candidate);
      if (distance <= budget && (!best || distance < best.distance)) best = { token, distance };
    }
  }
  if (!best || best.distance === 0) return null;

  const severity: Severity = labelSkelTokens.has(best.token) && best.distance === 1 ? "medium" : "low";
  return { matchType: "typo", severity, matchedToken: best.token };
}
