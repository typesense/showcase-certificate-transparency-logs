import { PRECERT_ENTRY, X509_ENTRY } from "../src/ctlog/leaf.ts";

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  let length: Buffer;
  if (body.length < 128) length = Buffer.from([body.length]);
  else {
    const bytes: number[] = [];
    for (let n = body.length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const set = (...parts: Buffer[]) => der(0x31, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const utf8 = (s: string) => der(0x0c, Buffer.from(s, "utf8"));

function name(org: string, cn: string): Buffer {
  const rdns: Buffer[] = [];
  if (cn) rdns.push(set(seq(oid("550403"), utf8(cn))));
  if (org) rdns.push(set(seq(oid("55040a"), utf8(org))));
  return seq(...rdns);
}

export interface TestCert {
  raw: Buffer;
  tbs: Buffer;
}

export function testCert(names: string[], issuerOrg: string, subjectCN: string): TestCert {
  const subject = name(issuerOrg, subjectCN);
  const sigAlg = seq(oid("2a8648ce3d040302"));
  const san = seq(...names.map((n) => der(0x82, Buffer.from(n, "ascii"))));
  const extensions = der(
    0xa3,
    seq(
      seq(oid("551d13"), der(0x01, Buffer.from([0xff])), der(0x04, seq())),
      seq(oid("551d11"), der(0x04, san)),
    ),
  );
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([42])),
    sigAlg,
    subject,
    seq(der(0x17, Buffer.from("260101000000Z")), der(0x17, Buffer.from("260401000000Z"))),
    subject,
    seq(seq(oid("2a8648ce3d0201"), oid("2a8648ce3d030107")), der(0x03, Buffer.alloc(66, 4))),
    extensions,
  );
  return { raw: seq(tbs, sigAlg, der(0x03, Buffer.alloc(72, 1))), tbs };
}

export function u24(b: Buffer): Buffer {
  return Buffer.concat([Buffer.from([b.length >> 16, (b.length >> 8) & 0xff, b.length & 0xff]), b]);
}

export function u16(b: Buffer): Buffer {
  return Buffer.concat([Buffer.from([b.length >> 8, b.length & 0xff]), b]);
}

export function header(timestampMs: number, type: number): Buffer {
  const h = Buffer.alloc(10);
  h.writeBigUInt64BE(BigInt(timestampMs));
  h.writeUInt16BE(type, 8);
  return h;
}

export function tileLeafX509(c: TestCert, timestampMs: number): Buffer {
  return Buffer.concat([
    header(timestampMs, X509_ENTRY),
    u24(c.raw),
    u16(Buffer.alloc(0)), // extensions
    u16(Buffer.alloc(32)), // one chain fingerprint
  ]);
}

export function tileLeafPrecert(c: TestCert, timestampMs: number): Buffer {
  return Buffer.concat([
    header(timestampMs, PRECERT_ENTRY),
    Buffer.alloc(32), // issuer_key_hash
    u24(c.tbs), // tbs_certificate
    u16(Buffer.alloc(0)), // extensions
    u24(c.raw), // pre_certificate
    u16(Buffer.alloc(0)), // precertificate_chain
  ]);
}
