import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Comment {
  file: string;
  line: number;
  endLine: number;
  text: string;
  standalone: boolean;
}

type Lang = "ts" | "css" | "html";

const LANGS: Record<string, Lang> = {
  ".ts": "ts",
  ".js": "ts",
  ".mjs": "ts",
  ".css": "css",
  ".html": "html",
};

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ROOTS = ["api", "public", "worker"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".vercel"]);
const BASELINE = join(REPO_DIR, ".comment-baseline.json");

const DIRECTIVES = [/^\/\/\/\s*<reference /, /^#!/];

const REGEX_BEFORE = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", ""]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await"]);

function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

function standaloneAt(src: string, start: number, end: number): boolean {
  const lineStart = src.lastIndexOf("\n", start - 1) + 1;
  const nextNewline = src.indexOf("\n", end);
  const lineEnd = nextNewline === -1 ? src.length : nextNewline;
  return src.slice(lineStart, start).trim() === "" && src.slice(end, lineEnd).trim() === "";
}

function skipQuoted(src: string, i: number, quote: string): number {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") j++;
    else if (src[j] === quote) return j + 1;
    else if (src[j] === "\n" && quote !== "`") return j;
  }
  return src.length;
}

function skipTemplate(src: string, i: number): number {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === "`") return j + 1;
    else if (c === "$" && src[j + 1] === "{") {
      let depth = 1;
      j += 2;
      while (j < src.length && depth > 0) {
        const d = src[j];
        if (d === "'" || d === '"') j = skipQuoted(src, j, d);
        else if (d === "`") j = skipTemplate(src, j);
        else {
          if (d === "{") depth++;
          else if (d === "}") depth--;
          j++;
        }
      }
    } else j++;
  }
  return src.length;
}

function skipRegex(src: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j]!)) j++;
      return j;
    } else if (c === "\n") return j;
  }
  return src.length;
}

function scanCode(src: string, lang: Lang): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let prev = "";
  let word = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out.push([i, stop]);
      i = stop;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out.push([i, stop]);
      i = stop;
      continue;
    }
    if (c === '"' || (c === "'" && lang !== "css")) {
      i = skipQuoted(src, i, c);
      prev = "a";
      word = "";
      continue;
    }
    if (c === "`" && lang === "ts") {
      i = skipTemplate(src, i);
      prev = "a";
      word = "";
      continue;
    }
    if (c === "/" && lang === "ts" && (REGEX_BEFORE.has(prev) || REGEX_KEYWORDS.has(word))) {
      i = skipRegex(src, i);
      prev = "a";
      word = "";
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      word = prev === "w" ? word + c : c;
      prev = "w";
    } else {
      prev = c;
      word = "";
    }
    i++;
  }
  return out;
}

function scanHtml(src: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = src.indexOf("<!--");
  while (i !== -1) {
    const end = src.indexOf("-->", i + 4);
    const stop = end === -1 ? src.length : end + 3;
    out.push([i, stop]);
    i = src.indexOf("<!--", stop);
  }
  return out;
}

export function findComments(src: string, file: string): Comment[] {
  const lang = LANGS[extname(file)];
  if (!lang) return [];
  const spans = lang === "html" ? scanHtml(src) : scanCode(src, lang);
  return spans
    .map(([start, end]) => ({
      file,
      line: lineAt(src, start),
      endLine: lineAt(src, end - 1),
      text: src.slice(start, end),
      standalone: standaloneAt(src, start, end),
    }))
    .filter((c) => !DIRECTIVES.some((d) => d.test(c.text.trim())));
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (LANGS[extname(entry)]) out.push(path);
  }
  return out;
}

export function scanRepo(root = REPO_DIR): Comment[] {
  return ROOTS.flatMap((r) => sourceFiles(join(root, r)))
    .sort()
    .flatMap((path) => findComments(readFileSync(path, "utf8"), relative(root, path)));
}

export function commentLinesByFile(comments: Comment[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of comments) counts[c.file] = (counts[c.file] ?? 0) + (c.endLine - c.line + 1);
  return counts;
}

export function linesShed(comments: Comment[]): number {
  return comments.filter((c) => c.standalone).reduce((sum, c) => sum + (c.endLine - c.line + 1), 0);
}

function readBaseline(): Record<string, number> {
  return existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, number>) : {};
}

function writeBaseline(counts: Record<string, number>): void {
  const sorted = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + "\n");
}

export function ratchetViolations(current: Record<string, number>, baseline: Record<string, number>): string[] {
  return Object.entries(current)
    .filter(([file, n]) => n > (baseline[file] ?? 0))
    .map(([file, n]) => `${file}: ${n} comment lines, allowed ${baseline[file] ?? 0}`);
}

function main(): void {
  const command = process.argv[2] ?? "check";
  const comments = scanRepo();
  const current = commentLinesByFile(comments);

  if (command === "list") {
    if (process.argv.includes("--json")) {
      process.stdout.write(JSON.stringify(comments, null, 2) + "\n");
      return;
    }
    for (const c of comments) console.log(`${c.file}:${c.line}${c.endLine > c.line ? `-${c.endLine}` : ""}  ${c.text.split("\n")[0]!.trim()}`);
    const total = Object.values(current).reduce((a, b) => a + b, 0);
    console.log(`\n${comments.length} comments, ${total} comment lines, ${linesShed(comments)} lines removable`);
    return;
  }

  if (command === "update") {
    const baseline = readBaseline();
    const raised = ratchetViolations(current, baseline);
    if (raised.length > 0 && existsSync(BASELINE) && !process.argv.includes("--force")) {
      console.error("Refusing to raise the comment baseline:\n  " + raised.join("\n  "));
      process.exit(1);
    }
    writeBaseline(current);
    console.log(`Baseline written: ${Object.values(current).reduce((a, b) => a + b, 0)} comment lines in ${Object.keys(current).length} files.`);
    return;
  }

  const baseline = readBaseline();
  const violations = ratchetViolations(current, baseline);
  if (violations.length > 0) {
    console.error("New code comments aren't allowed. Put the reason in the commit message instead.\n  " + violations.join("\n  "));
    process.exit(1);
  }
  const lowered = Object.entries(baseline).filter(([file, n]) => (current[file] ?? 0) < n);
  if (lowered.length > 0) {
    console.log(`Comments went down in ${lowered.length} files. Run "npm run lint:comments:update" to lock that in.`);
  }
  const total = Object.values(current).reduce((a, b) => a + b, 0);
  console.log(`Comment ratchet OK: ${total} comment lines remain.`);
}

if (import.meta.main) main();
