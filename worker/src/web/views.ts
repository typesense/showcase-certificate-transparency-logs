import type { Lookalike } from "../lookalikes.ts";
import { wordSpans } from "../normalize.ts";
import type { MatchType } from "../typesense.ts";

export interface Segment {
  text: string;
  hit?: true;
}

export function hostnameSegments(hostname: string, from: number, to: number): Segment[] {
  const spans = wordSpans(hostname);
  const first = spans[from];
  const last = spans[to];
  if (!first || !last || to < from) return [{ text: hostname }];
  const segments: Segment[] = [];
  if (first.start > 0) segments.push({ text: hostname.slice(0, first.start) });
  segments.push({ text: hostname.slice(first.start, last.end), hit: true });
  if (last.end < hostname.length) segments.push({ text: hostname.slice(last.end) });
  return segments;
}

export interface SearchResultView {
  hostname: string;
  display: string;
  punycode?: string;
  segments: Segment[];
  match_type: MatchType;
  seen_at: number;
}

export function searchResultView({ host, match }: Lookalike): SearchResultView {
  const display = host.hostname_unicode ?? host.hostname;
  return {
    hostname: host.hostname,
    display,
    ...(host.hostname_unicode ? { punycode: host.hostname } : {}),
    segments: hostnameSegments(display, match.from, match.to),
    match_type: match.matchType,
    seen_at: host.seen_at,
  };
}

export interface RecentView {
  hostname: string;
  display: string;
  punycode?: string;
  public_suffix: string;
  wildcard: boolean;
  ct_log: string;
  seen_at: number;
}

export function recentView(host: {
  hostname: string;
  hostname_unicode?: string;
  public_suffix: string;
  wildcard: boolean;
  ct_log: string;
  seen_at: number;
}): RecentView {
  return {
    hostname: host.hostname,
    display: host.hostname_unicode ?? host.hostname,
    ...(host.hostname_unicode ? { punycode: host.hostname } : {}),
    public_suffix: host.public_suffix,
    wildcard: host.wildcard,
    ct_log: host.ct_log,
    seen_at: host.seen_at,
  };
}
