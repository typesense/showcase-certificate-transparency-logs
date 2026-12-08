import type { AlertDocument } from "../typesense.ts";

const useColor = process.stdout.isTTY && !process.env["NO_COLOR"];
const paint = (code: number) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
export const red = paint(31);
export const yellow = paint(33);
export const dim = paint(2);
export const bold = paint(1);

export function formatAlert(alert: AlertDocument): string {
  const label = alert.severity.toUpperCase().padEnd(6);
  const severity = alert.severity === "high" ? red(label) : alert.severity === "medium" ? yellow(label) : dim(label);
  const unicode = alert.hostname_unicode ? ` ${dim(`(${alert.hostname_unicode})`)}` : "";
  return `${severity} ${bold(alert.brand.padEnd(10))} ${alert.match_type.padEnd(9)} ${alert.hostname}${unicode} ${dim(alert.issuer)}`;
}

export function formatTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().replace("T", " ").slice(0, 19);
}
