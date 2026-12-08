import { gunzipSync } from "node:zlib";

export interface Cert {
  names: string[];
  issuer: string;
  log: string;
  timestamp: number;
}

export const X509_ENTRY = 0;
export const PRECERT_ENTRY = 1;

export interface RawEntry {
  timestampMs: number;
  isPrecert: boolean;
  tbs?: Buffer;
  cert?: Buffer;
}

class ParseError extends Error {}

function u64(b: Buffer, at: number): number {
  return b.readUInt32BE(at) * 2 ** 32 + b.readUInt32BE(at + 4);
}

class Reader {
  #b: Buffer;
  #at = 0;

  constructor(b: Buffer) {
    this.#b = b;
  }

  get left(): number {
    return this.#b.length - this.#at;
  }

  skip(n: number, what: string): void {
    if (this.left < n) throw new ParseError(`truncated ${what}`);
    this.#at += n;
  }

  u16(): number {
    if (this.left < 2) throw new ParseError("truncated 16-bit length");
    const n = this.#b.readUInt16BE(this.#at);
    this.#at += 2;
    return n;
  }

  u64(): number {
    const n = u64(this.#b, this.#at);
    this.#at += 8;
    return n;
  }

  vec16(): Buffer {
    const n = this.u16();
    if (this.left < n) throw new ParseError("truncated 16-bit body");
    return this.#take(n);
  }

  vec24(): Buffer {
    if (this.left < 3) throw new ParseError("truncated 24-bit length");
    const n = (this.#b[this.#at]! << 16) | (this.#b[this.#at + 1]! << 8) | this.#b[this.#at + 2]!;
    this.#at += 3;
    if (this.left < n) throw new ParseError("truncated 24-bit body");
    return this.#take(n);
  }

  #take(n: number): Buffer {
    const out = this.#b.subarray(this.#at, this.#at + n);
    this.#at += n;
    return out;
  }
}

export function parseTile(b: Buffer): { entries: RawEntry[]; error?: Error } {
  const entries: RawEntry[] = [];
  const r = new Reader(b);
  try {
    while (r.left > 0) {
      if (r.left < 10) throw new ParseError("truncated tile leaf");
      const timestampMs = r.u64();
      const type = r.u16();
      if (type === X509_ENTRY) {
        const cert = r.vec24();
        r.vec16(); // extensions
        r.vec16(); // certificate_chain fingerprints
        entries.push({ timestampMs, isPrecert: false, cert });
      } else if (type === PRECERT_ENTRY) {
        r.skip(32, "issuer key hash"); // issuer_key_hash
        const tbs = r.vec24(); // tbs_certificate
        r.vec16(); // extensions
        r.vec24(); // pre_certificate
        r.vec16(); // precertificate_chain fingerprints
        entries.push({ timestampMs, isPrecert: true, tbs });
      } else {
        throw new ParseError(`unknown entry type ${type}`);
      }
    }
  } catch (err) {
    return { entries, error: err as Error };
  }
  return { entries };
}

export function parseMerkleTreeLeaf(b: Buffer): RawEntry {
  if (b.length < 12 || b[0] !== 0 || b[1] !== 0) throw new ParseError("unsupported leaf header"); // version v1, leaf type timestamped_entry
  const timestampMs = u64(b, 2);
  const type = b.readUInt16BE(10);
  const r = new Reader(b.subarray(12));
  if (type === X509_ENTRY) return { timestampMs, isPrecert: false, cert: r.vec24() };
  if (type === PRECERT_ENTRY) {
    r.skip(32, "issuer key hash"); // issuer_key_hash
    return { timestampMs, isPrecert: true, tbs: r.vec24() };
  }
  throw new ParseError(`unknown entry type ${type}`);
}

const TAG_BOOLEAN = 0x01;
const TAG_INTEGER = 0x02;
const TAG_OCTET_STRING = 0x04;
const TAG_OID = 0x06;
const TAG_SEQUENCE = 0x30;
const TAG_SET = 0x31;
const TAG_VERSION = 0xa0; // [0] EXPLICIT version
const TAG_ISSUER_UID = 0x81; // [1] IMPLICIT issuerUniqueID
const TAG_SUBJECT_UID = 0x82; // [2] IMPLICIT subjectUniqueID
const TAG_EXTENSIONS = 0xa3; // [3] EXPLICIT extensions
const TAG_DNS_NAME = 0x82; // GeneralName [2] dNSName

const OID_SAN = "551d11"; // 2.5.29.17 subjectAltName
const OID_O = "55040a"; // 2.5.4.10 organizationName
const OID_CN = "550403"; // 2.5.4.3 commonName

class Der {
  #b: Buffer;
  #at = 0;

  constructor(b: Buffer) {
    this.#b = b;
  }

  get empty(): boolean {
    return this.#at >= this.#b.length;
  }

  peek(): number | undefined {
    return this.#b[this.#at];
  }

  readAny(): { tag: number; body: Buffer; element: Buffer } | null {
    const b = this.#b;
    let at = this.#at;
    if (b.length - at < 2) return null;
    const tag = b[at++]!;
    if ((tag & 0x1f) === 0x1f) return null;
    let len = b[at++]!;
    if (len & 0x80) {
      const bytes = len & 0x7f;
      if (bytes === 0 || bytes > 4 || b.length - at < bytes) return null;
      len = 0;
      for (let i = 0; i < bytes; i++) len = len * 256 + b[at++]!;
      if (len < 128) return null;
    }
    if (b.length - at < len) return null;
    const start = this.#at;
    this.#at = at + len;
    return { tag, body: b.subarray(at, at + len), element: b.subarray(start, at + len) };
  }

  read(tag: number): Buffer | null {
    if (this.peek() !== tag) return null;
    return this.readAny()?.body ?? null;
  }

  skip(tag: number): boolean {
    return this.read(tag) !== null;
  }

  skipOptional(tag: number): boolean {
    return this.peek() !== tag || this.skip(tag);
  }
}

function nameAttrs(name: Buffer): { o: string; cn: string } {
  let o = "";
  let cn = "";
  const rdns = new Der(name);
  while (!rdns.empty) {
    const rdn = rdns.read(TAG_SET);
    if (!rdn) break;
    const atvs = new Der(rdn);
    while (!atvs.empty) {
      const atv = atvs.read(TAG_SEQUENCE);
      if (!atv) break;
      const parts = new Der(atv);
      const oid = parts.read(TAG_OID);
      const value = oid && parts.readAny();
      if (!oid || !value) break;
      const id = oid.toString("hex");
      if (id === OID_O && o === "") o = value.body.toString("utf8");
      else if (id === OID_CN && cn === "") cn = value.body.toString("utf8");
    }
  }
  return { o, cn };
}

function containsFold(list: string[], s: string): boolean {
  const lower = s.toLowerCase();
  return list.some((v) => v.toLowerCase() === lower);
}

export function tbsOf(certDer: Buffer): Buffer {
  const cert = new Der(certDer).read(TAG_SEQUENCE);
  const tbs = cert && new Der(cert).readAny();
  if (!tbs || tbs.tag !== TAG_SEQUENCE) throw new ParseError("malformed certificate");
  return tbs.element;
}

export function extract(tbsDer: Buffer): { issuer: string; names: string[] } {
  const outer = new Der(tbsDer).read(TAG_SEQUENCE);
  if (!outer) throw new ParseError("malformed TBSCertificate");
  const tbs = new Der(outer);
  let issuerName: Buffer | null = null;
  let subject: Buffer | null = null;
  if (
    !tbs.skipOptional(TAG_VERSION) ||
    !tbs.skip(TAG_INTEGER) || // serialNumber
    !tbs.skip(TAG_SEQUENCE) || // signature
    !(issuerName = tbs.read(TAG_SEQUENCE)) ||
    !tbs.skip(TAG_SEQUENCE) || // validity
    !(subject = tbs.read(TAG_SEQUENCE)) ||
    !tbs.skip(TAG_SEQUENCE) // subjectPublicKeyInfo
  ) {
    throw new ParseError("malformed TBSCertificate fields");
  }
  const issuerAttrs = nameAttrs(issuerName);
  const issuer = issuerAttrs.o || issuerAttrs.cn || "unknown";
  const subjectCN = nameAttrs(subject).cn;

  if (!tbs.skipOptional(TAG_ISSUER_UID) || !tbs.skipOptional(TAG_SUBJECT_UID)) throw new ParseError("malformed unique IDs");
  const names: string[] = [];
  if (tbs.peek() === TAG_EXTENSIONS) {
    const wrap = tbs.read(TAG_EXTENSIONS);
    const extsBody = wrap && new Der(wrap).read(TAG_SEQUENCE);
    if (!extsBody) throw new ParseError("malformed extensions");
    const exts = new Der(extsBody);
    while (!exts.empty) {
      const ext = exts.read(TAG_SEQUENCE);
      const fields = ext && new Der(ext);
      const oid = fields?.read(TAG_OID);
      if (!fields || !oid) throw new ParseError("malformed extension");
      if (oid.toString("hex") !== OID_SAN) continue;
      const value = fields.skipOptional(TAG_BOOLEAN) ? fields.read(TAG_OCTET_STRING) : null;
      const generalNames = value && new Der(value).read(TAG_SEQUENCE);
      if (!generalNames) throw new ParseError("malformed subjectAltName");
      const gns = new Der(generalNames);
      while (!gns.empty) {
        const gn = gns.readAny();
        if (!gn) break;
        if (gn.tag === TAG_DNS_NAME) names.push(gn.body.toString("utf8"));
      }
    }
  }
  if (subjectCN.includes(".") && !containsFold(names, subjectCN)) names.push(subjectCN);
  return { issuer, names };
}

export function toCert(entry: RawEntry, log: string): Cert {
  const tbs = entry.isPrecert ? entry.tbs : entry.cert && tbsOf(entry.cert);
  if (!tbs) throw new ParseError("empty entry");
  const { issuer, names } = extract(tbs);
  return { names, issuer, log, timestamp: Math.floor(entry.timestampMs / 1000) };
}

interface NamesEntry {
  Timestamp?: number;
  Subject?: { CommonName?: string };
  DNS?: string[] | null;
}

export function parseNamesTile(b: Buffer, log: string): { certs: Cert[]; error?: Error } {
  const certs: Cert[] = [];
  for (const raw of b.toString("utf8").split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    let entry: NamesEntry;
    try {
      entry = JSON.parse(line) as NamesEntry;
    } catch (err) {
      return { certs, error: new ParseError(`names tile line ${certs.length}: ${(err as Error).message}`) };
    }
    const names = Array.isArray(entry.DNS) ? entry.DNS.filter((n) => typeof n === "string") : [];
    const cn = entry.Subject?.CommonName;
    if (typeof cn === "string" && cn.includes(".") && !containsFold(names, cn)) names.push(cn);
    certs.push({ names, issuer: "", log, timestamp: Math.trunc((entry.Timestamp ?? 0) / 1000) });
  }
  return { certs };
}

export function maybeGunzip(b: Buffer): Buffer {
  if (b.length < 2 || b[0] !== 0x1f || b[1] !== 0x8b) return b;
  return gunzipSync(b);
}
