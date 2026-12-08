import type { Lookalike } from "../lookalikes.ts";
import { skeletonize } from "../normalize.ts";
import type { MatchType } from "../typesense.ts";

export interface Segment {
  text: string;
  hit?: true;
}

export function hostnameSegments(hostname: string, matchedToken: string): Segment[] {
  const segments: Segment[] = [];
  for (const [i, part] of hostname.split(/([.\-_]+)/).entries()) {
    if (part === "") continue;
    const isWord = i % 2 === 0;
    const hit = isWord && (part === matchedToken || skeletonize(part) === matchedToken);
    const last = segments.at(-1);
    if (hit) segments.push({ text: part, hit: true });
    else if (last && !last.hit) last.text += part;
    else segments.push({ text: part });
  }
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
    segments: hostnameSegments(display, match.matchedToken),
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
