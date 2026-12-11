import { isIP } from "node:net";
import { domainToUnicode } from "node:url";
import { getDomain, parse } from "tldts";

const CONFUSABLES: Record<string, string> = {
  "а": "a", "в": "b", "с": "c", "ԁ": "d", "е": "e", "ё": "e", "һ": "h", "і": "i", "ї": "i",
  "ј": "j", "к": "k", "ӏ": "l", "м": "m", "п": "n", "о": "o", "р": "p", "ԛ": "q", "г": "r",
  "ѕ": "s", "т": "t", "ц": "u", "ѵ": "v", "ԝ": "w", "х": "x", "у": "y", "з": "e",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p",
  "τ": "t", "υ": "u", "χ": "x", "γ": "y",
  "ı": "i", "ɡ": "g", "ł": "l", "ø": "o", "đ": "d", "ħ": "h",
};

const LEET: Record<string, string> = { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };
const MULTI_CHAR: Array<[RegExp, string]> = [
  [/rn/g, "m"],
  [/vv/g, "w"],
  [/cl/g, "d"],
];
const MARK = /\p{M}/u;
const LABEL = /^[a-z0-9_-]{1,63}$/;

export const TOKEN_SEPARATORS = [".", "-", "_"];

const WORD = /[\p{L}\p{M}\p{N}]+/gu;

export interface WordSpan {
  word: string;
  start: number;
  end: number;
}

export function wordSpans(text: string): WordSpan[] {
  return [...text.matchAll(WORD)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
}

export function wordsOf(text: string): string[] {
  return text.match(WORD) ?? [];
}

export interface SearchTerm {
  text: string;
  words: string[];
}

export function parseSearchTerm(raw: string): SearchTerm {
  let text = raw.trim().toLowerCase().normalize("NFC").replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  text = text.split(/[/?#]/, 1)[0]!.replace(/:\d*$/, "");
  if (text.includes("xn--")) text = text.split(/\s+/).map(toUnicode).join(" ");
  text = text.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");
  return { text, words: wordsOf(text) };
}

export function toUnicode(hostname: string): string {
  if (!hostname.includes("xn--")) return hostname;
  return domainToUnicode(hostname) || hostname;
}

export function skeletonize(hostname: string): string {
  let out = "";
  for (const ch of toUnicode(hostname).normalize("NFKD")) {
    if (MARK.test(ch)) continue;
    out += CONFUSABLES[ch] ?? LEET[ch] ?? ch;
  }
  for (const [pattern, replacement] of MULTI_CHAR) out = out.replace(pattern, replacement);
  return out.replaceAll("i", "l");
}

export interface NormalizedHost {
  hostname: string;
  unicode?: string;
  skeleton: string;
  registeredDomain: string;
  publicSuffix: string;
  icannDomain: string;
  wildcard: boolean;
}

function validLabels(hostname: string): boolean {
  return hostname.split(".").every((label) => LABEL.test(label));
}

export function normalizeHostname(raw: string): NormalizedHost | null {
  let hostname = raw.trim().toLowerCase().replace(/\.$/, "");
  const wildcard = hostname.startsWith("*.");
  if (wildcard) hostname = hostname.slice(2);
  if (hostname.length === 0 || hostname.length > 253 || hostname.includes("*")) return null;
  if (!validLabels(hostname) || isIP(hostname) !== 0) return null;

  const parsed = parse(hostname, { allowPrivateDomains: true });
  if (parsed.isIp || !parsed.domain || !parsed.publicSuffix || !(parsed.isIcann || parsed.isPrivate)) return null;
  const icannDomain = getDomain(hostname);
  if (!icannDomain) return null;

  const unicode = toUnicode(hostname);
  return {
    hostname,
    ...(unicode !== hostname ? { unicode } : {}),
    skeleton: skeletonize(hostname),
    registeredDomain: parsed.domain,
    publicSuffix: parsed.publicSuffix,
    icannDomain,
    wildcard,
  };
}
