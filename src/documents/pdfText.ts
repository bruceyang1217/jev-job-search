/**
 * Reads the text back out of a PDF the tool printed, with nothing but the standard library: the
 * objects, their Flate streams, each font's ToUnicode map, and the text operators of each page.
 * It is written for the PDFs Chrome prints (the only ones the tool makes) and is used to prove a
 * tailored resume says what it was meant to say: every bullet is there, nothing was clipped, and
 * an ATS that reads the file gets real text. A PDF it cannot read gives back no text, never a guess.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

type Obj = { dict: string; stream: Buffer | null };

export type PdfText = { pages: string[]; text: string };

/** The SHA-256 of a file or a buffer, as hex. */
export const sha256 = (data: Buffer | string): string => createHash("sha256").update(typeof data === "string" ? readFileSync(data) : data).digest("hex");

/** True when the bytes start like a PDF and end with its trailer. */
export const looksLikePdf = (pdf: Buffer): boolean => pdf.subarray(0, 5).toString("latin1") === "%PDF-" && pdf.subarray(-1024).toString("latin1").includes("%%EOF");

function objects(pdf: Buffer): Map<number, Obj> {
  const src = pdf.toString("latin1");
  const out = new Map<number, Obj>();
  const re = /(?:^|[\r\n\s])(\d+)\s+0\s+obj\b/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const num = Number(m[1]);
    const start = m.index + m[0].length;
    const end = src.indexOf("endobj", start);
    if (end < 0) break;
    const body = src.slice(start, end);
    const at = body.search(/stream\r?\n/);
    let stream: Buffer | null = null;
    let dict = body;
    if (at >= 0) {
      dict = body.slice(0, at);
      const from = start + at + (body[at + 6] === "\r" ? 8 : 7);
      const stop = src.lastIndexOf("endstream", end);
      let raw = pdf.subarray(from, stop);
      // The stream ends with an end-of-line before `endstream`; zlib does not mind trailing bytes, but other filters would.
      if (/\/FlateDecode/.test(dict)) {
        try {
          raw = inflateSync(raw);
        } catch {
          raw = Buffer.alloc(0);
        }
      } else if (/\/Filter/.test(dict)) raw = Buffer.alloc(0);
      stream = raw;
    }
    out.set(num, { dict, stream });
    re.lastIndex = end;
  }
  return out;
}

const ref = (dict: string, key: string): number | null => {
  const m = new RegExp(`/${key}\\s+(\\d+)\\s+0\\s+R`).exec(dict);
  return m ? Number(m[1]) : null;
};

/** The ToUnicode map of one font: code (as hex, upper case) to text. */
export function parseCMap(cmap: string): { map: Map<string, string>; bytes: number } {
  const map = new Map<string, string>();
  const space = /begincodespacerange\s*<([0-9A-Fa-f]+)>/.exec(cmap);
  const bytes = space ? Math.max(1, space[1]!.length / 2) : 1;
  const hexText = (h: string) => {
    let s = "";
    for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    return s;
  };
  for (const block of cmap.match(/beginbfchar([\s\S]*?)endbfchar/g) ?? []) {
    for (const m of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(m[1]!.toUpperCase(), hexText(m[2]!));
  }
  for (const block of cmap.match(/beginbfrange([\s\S]*?)endbfrange/g) ?? []) {
    for (const m of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]+>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1]!, 16);
      const hi = parseInt(m[2]!, 16);
      const width = m[1]!.length;
      const dst = m[3]!;
      for (let c = lo; c <= hi && c - lo < 65536; c++) {
        const key = c.toString(16).toUpperCase().padStart(width, "0");
        if (dst.startsWith("[")) {
          const list = [...dst.matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]!);
          const item = list[c - lo];
          if (item) map.set(key, hexText(item));
        } else {
          const base = dst.slice(1, -1);
          const last = parseInt(base.slice(-4), 16) + (c - lo);
          map.set(key, hexText(base.slice(0, -4) + last.toString(16).padStart(4, "0")));
        }
      }
    }
  }
  return { map, bytes };
}

/** The pages in reading order: the Kids of the page tree, depth first. */
function pageOrder(objs: Map<number, Obj>): number[] {
  const catalog = [...objs.values()].find((o) => /\/Type\s*\/Catalog/.test(o.dict));
  const root = catalog ? ref(catalog.dict, "Pages") : null;
  const out: number[] = [];
  const walk = (n: number, depth: number) => {
    const o = objs.get(n);
    if (!o || depth > 20) return;
    if (/\/Type\s*\/Pages\b/.test(o.dict)) {
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(o.dict)?.[1] ?? "";
      for (const k of kids.matchAll(/(\d+)\s+0\s+R/g)) walk(Number(k[1]), depth + 1);
    } else if (/\/Type\s*\/Page\b/.test(o.dict)) out.push(n);
  };
  if (root !== null) walk(root, 0);
  if (!out.length) for (const [n, o] of objs) if (/\/Type\s*\/Page(?![s\w])/.test(o.dict)) out.push(n);
  return out;
}

const literal = (s: string): string =>
  s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c: string) => {
    if (/^[0-7]+$/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" } as Record<string, string>)[c] ?? c;
  });

function pageText(objs: Map<number, Obj>, pageNum: number): string {
  const page = objs.get(pageNum);
  if (!page) return "";
  const resNum = ref(page.dict, "Resources");
  const resources = resNum !== null ? (objs.get(resNum)?.dict ?? "") : page.dict;
  const fontBlock = /\/Font\s*<<([\s\S]*?)>>/.exec(resources)?.[1] ?? (() => {
    const n = ref(resources, "Font");
    return n !== null ? (objs.get(n)?.dict ?? "") : "";
  })();
  const fonts = new Map<string, { map: Map<string, string>; bytes: number }>();
  for (const m of fontBlock.matchAll(/\/([\w.+-]+)\s+(\d+)\s+0\s+R/g)) {
    const font = objs.get(Number(m[2]));
    const tu = font ? ref(font.dict, "ToUnicode") : null;
    const cmap = tu !== null ? objs.get(tu)?.stream : null;
    if (cmap) fonts.set(m[1]!, parseCMap(cmap.toString("latin1")));
  }
  const contents: number[] = [];
  const one = ref(page.dict, "Contents");
  if (one !== null) contents.push(one);
  else for (const k of (/\/Contents\s*\[([^\]]*)\]/.exec(page.dict)?.[1] ?? "").matchAll(/(\d+)\s+0\s+R/g)) contents.push(Number(k[1]));
  const ops = contents.map((n) => objs.get(n)?.stream?.toString("latin1") ?? "").join("\n");

  let font: { map: Map<string, string>; bytes: number } | undefined;
  let out = "";
  let lastY: number | null = null;
  const decodeHex = (h: string) => {
    if (!font) return "";
    const width = font.bytes * 2;
    let s = "";
    for (let i = 0; i + width <= h.length; i += width) s += font.map.get(h.slice(i, i + width).toUpperCase()) ?? "";
    return s;
  };
  const decodeLiteral = (s: string) => {
    const raw = literal(s);
    if (!font) return raw;
    let hex = "";
    for (const ch of raw) hex += ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
    return decodeHex(hex);
  };
  const newLine = (y: number | null) => {
    if (y === null || lastY === null || Math.abs(y - lastY) > 0.5) {
      if (out && !out.endsWith("\n")) out += "\n";
    }
    if (y !== null) lastY = y;
  };
  const tokens = /\/([\w.+-]+)\s+[-\d.]+\s+Tf|([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+Tm|([-\d.]+)\s+([-\d.]+)\s+T[dD]|<([0-9A-Fa-f\s]*)>\s*Tj|\(((?:\\.|[^\\)])*)\)\s*Tj|\[((?:[^\]\\]|\\.)*)\]\s*TJ|\bT\*|\bET\b/g;
  for (const m of ops.matchAll(tokens)) {
    if (m[1]) font = fonts.get(m[1]);
    else if (m[7] !== undefined) newLine(Number(m[7]));
    else if (m[9] !== undefined) {
      const ty = Number(m[9]);
      if (Math.abs(ty) > 0.5) {
        newLine(null);
        lastY = null;
      }
    } else if (m[10] !== undefined) out += decodeHex(m[10].replace(/\s+/g, ""));
    else if (m[11] !== undefined) out += decodeLiteral(m[11]);
    else if (m[12] !== undefined) {
      for (const part of m[12].matchAll(/<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\)])*)\)|(-?[\d.]+)/g)) {
        if (part[1] !== undefined) out += decodeHex(part[1].replace(/\s+/g, ""));
        else if (part[2] !== undefined) out += decodeLiteral(part[2]);
        else if (part[3] !== undefined && Number(part[3]) < -200) out += " ";
      }
    } else if (m[0] === "T*") newLine(null);
  }
  return out.replace(/[ \t]+\n/g, "\n").trim();
}

/** The text of every page of a PDF. A PDF with no readable text gives empty pages. */
export function pdfText(pdf: Buffer): PdfText {
  const objs = objects(pdf);
  const pages = pageOrder(objs).map((n) => pageText(objs, n));
  return { pages, text: pages.join("\n\f\n") };
}

/** Text folded for comparing what was meant against what a PDF shows: compatibility forms, no case, letters and digits only. */
export const foldText = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, "");
