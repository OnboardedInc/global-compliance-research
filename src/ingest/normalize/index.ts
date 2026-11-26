// Normalizers turn raw snapshot bytes into a structured document: a flat list
// of nodes with stable structural paths (title, part, section, clause), plus
// links, edition markers and a quality score (GCL-ING-02). Diffs and
// citations both work on these paths, so layout changes don't look like
// legal changes (GCL-CHG-01).

import { type ChildNode, type Element, isTag, isText } from "domhandler";
import { parseDocument } from "htmlparser2";

import type { DocNode, NormalizedDoc } from "../../domain/Source.ts";

export const NORMALIZER_VERSION = "2";

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

const textOf = (node: ChildNode): string => {
  if (isText(node)) return node.data;
  if (isTag(node)) {
    if (node.name === "br") return "\n";
    return node.children.map(textOf).join("");
  }
  return "";
};

const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&sect;/g, "§")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—")
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&rdquo;|&ldquo;/g, '"');

export const slug = (s: string) =>
  collapse(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "untitled";

// ---------------------------------------------------------------------------
// Edition markers on forms and posters (GCL-CHG-05)
// ---------------------------------------------------------------------------

const EDITION_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ["edition", /\bEdition(?:\s+Date)?\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/gi],
  ["revision", /\bRev(?:ision|\.)?\s*(?:Date)?\s*:?\s*(\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?)/gi],
  ["revision", /\(Rev\.?\s*([^)]{2,20})\)/gi],
  ["revision", /\bRev\.?\s*(\d{1,3}\s*\(\d{1,2}-\d{2,4}\))/gi],
  ["omb_number", /\bOMB\s+No\.?\s*:?\s*(\d{4}-\d{4})/gi],
  ["expires", /\bExpires?\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/gi],
  ["poster_revised", /\b(?:Revised|Updated)\s*:?\s*((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4})/gi],
];

export const findEditions = (text: string): NormalizedDoc["editions"] => {
  const out = new Map<string, { label: string; value: string }>();
  for (const [label, re] of EDITION_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const value = collapse(m[1]!);
      out.set(`${label}:${value}`, { label, value });
    }
  }
  return [...out.values()].slice(0, 20);
};

// ---------------------------------------------------------------------------
// eCFR XML
// ---------------------------------------------------------------------------

type MarkerLevel = 1 | 2 | 3 | 4 | 5 | 6;
type Stack = ReadonlyArray<{ level: MarkerLevel; marker: string }>;
const ROMAN = /^(?=[ivxl]+$)l?x{0,3}(ix|iv|v?i{0,3})$/;
const ITALIC_OPEN = "\u0001";
const ITALIC_CLOSE = "\u0002";

/**
 * CFR paragraph levels: (a) (1) (i) (A) then italic (1) and italic (i).
 * Italics come from the markup. Single letters that are also roman numerals
 * ("i", "v", "x") are decided by the next paragraph's marker, then by context.
 */
const markerLevel = (marker: string, italic: boolean, stack: Stack, next: string | undefined, italicDoc: boolean): MarkerLevel => {
  const has = (l: number) => stack.some((s) => s.level === l);
  const deepest = stack[stack.length - 1]?.level ?? 0;
  if (/^\d+$/.test(marker)) {
    if (italic) return 5;
    // Without italics in the document, a number below an uppercase letter is the fifth level.
    return !italicDoc && has(4) && deepest >= 4 ? 5 : 2;
  }
  if (/^[A-Z]+$/.test(marker)) return 4;
  if (!/^[a-z]+$/.test(marker) || !ROMAN.test(marker)) return 1;
  if (italic) return 6;
  if (marker.length > 1) return has(5) && deepest >= 5 && !italicDoc ? 6 : 3;
  const romanNext: Record<string, string> = { i: "ii", v: "vi", x: "xi", l: "li" };
  const alphaNext = String.fromCharCode(marker.charCodeAt(0) + 1);
  if (next === romanNext[marker]) return has(5) && deepest >= 5 && !italicDoc ? 6 : 3;
  if (next === alphaNext) return 1;
  const alphaPrev = String.fromCharCode(marker.charCodeAt(0) - 1);
  if (stack.find((s) => s.level === 1)?.marker === alphaPrev) return 1;
  return deepest >= 2 ? 3 : 1;
};

/** Text of an element with italic runs wrapped in sentinels, so leading markers can be read with their style. */
const markedText = (node: ChildNode): string => {
  if (isText(node)) return node.data;
  if (!isTag(node)) return "";
  const inner = node.children.map(markedText).join("");
  const italic = node.name === "I" || (node.name === "E" && ["03", "04", "05"].includes(node.attribs.T ?? ""));
  return italic ? `${ITALIC_OPEN}${inner}${ITALIC_CLOSE}` : inner;
};

// The italic run may wrap the whole marker, "<I>(1)</I>", or only its body, "(<E T="03">1</E>)".
const LEADING = new RegExp(
  `^\\s*(${ITALIC_OPEN}\\s*)?\\(\\s*(${ITALIC_OPEN}\\s*)?([0-9]{1,3}|[a-z]{1,4}|[A-Z]{1,3})\\s*(${ITALIC_CLOSE}\\s*)?\\)(\\s*${ITALIC_CLOSE})?\\s*`,
);

const leadingMarkers = (marked: string): { markers: Array<{ marker: string; italic: boolean }>; rest: string } => {
  const markers: Array<{ marker: string; italic: boolean }> = [];
  let rest = marked;
  for (let m = LEADING.exec(rest); m && markers.length < 6; m = LEADING.exec(rest)) {
    markers.push({ marker: m[3]!, italic: (!!m[1] && !!m[5]) || (!!m[2] && !!m[4]) });
    rest = rest.slice(m[0].length);
  }
  return { markers, rest };
};

/** Normalize an eCFR versioner XML response (one section, or a part with many). */
export const normalizeEcfrXml = (xml: string): NormalizedDoc => {
  const doc = parseDocument(xml, { xmlMode: true });
  const nodes: DocNode[] = [];
  const sections: Element[] = [];
  const walk = (n: ChildNode) => {
    if (!isTag(n)) return;
    if ((n.name === "DIV8" && n.attribs.TYPE === "SECTION") || n.name === "SECTION") sections.push(n);
    else n.children.forEach(walk);
  };
  doc.children.forEach(walk);
  let title: string | undefined;
  for (const sec of sections) {
    // eCFR uses DIV8 N="274a.2" with HEAD; the annual CFR uses SECTION with SECTNO and SUBJECT.
    const sectno = sec.children.find((c): c is Element => isTag(c) && c.name === "SECTNO");
    const subject = sec.children.find((c): c is Element => isTag(c) && (c.name === "SUBJECT" || c.name === "RESERVED"));
    const num = sec.attribs.N ?? (sectno ? collapse(textOf(sectno)).replace(/^§+\s*/, "") : "section");
    const head = sec.children.find((c): c is Element => isTag(c) && c.name === "HEAD");
    const heading = head
      ? collapse(decodeEntities(textOf(head)))
      : sectno
        ? collapse(decodeEntities(`${textOf(sectno)} ${subject ? textOf(subject) : ""}`))
        : num;
    title ??= heading;
    nodes.push({ path: num, kind: "section", heading, text: heading, level: 0 });
    let stack: Array<{ level: MarkerLevel; marker: string }> = [];
    const seen = new Map<string, number>();
    const paragraphs: Element[] = [];
    const collect = (n: ChildNode) => {
      if (!isTag(n)) return;
      if (["P", "FP", "NOTE", "EXTRACT"].includes(n.name)) paragraphs.push(n);
      else if (!["HEAD", "CITA", "SECTNO", "SUBJECT", "AUTH", "SOURCE"].includes(n.name)) n.children.forEach(collect);
    };
    sec.children.forEach(collect);
    const parsed = paragraphs
      .map((p) => {
        const marked = decodeEntities(markedText(p));
        const text = collapse(marked.replace(/[\u0001\u0002]/g, ""));
        return { text, ...leadingMarkers(marked) };
      })
      .filter((p) => p.text);
    const italicDoc = parsed.some((p) => p.markers.some((m) => m.italic));
    for (const [i, p] of parsed.entries()) {
      const text = p.text;
      const markers = p.markers;
      const rest = collapse(p.rest.replace(/[\u0001\u0002]/g, ""));
      markers.forEach((m, j) => {
        const next = j + 1 < markers.length ? markers[j + 1]!.marker : parsed[i + 1]?.markers[0]?.marker;
        const level = markerLevel(m.marker, m.italic, stack, next, italicDoc);
        stack = stack.filter((s) => s.level < level);
        stack.push({ level, marker: m.marker });
      });
      // eCFR runs child paragraphs into their parent's text: "(b) Heading—(1) Heading. (i) Text".
      // Only a marker after an em dash or a sentence end, one level deeper, counts; cross-references
      // like "paragraph (b)(1)(v)" are never preceded by either.
      if (markers.length) {
        const inline = /(?:—|\.\s)\s*\(([0-9]{1,3}|[a-z]{1,4}|[A-Z]{1,3})\)\s/g;
        for (const m of rest.matchAll(inline)) {
          const marker = m[1]!;
          const deepest = stack[stack.length - 1]?.level ?? 0;
          const level = markerLevel(marker, false, stack, undefined, italicDoc);
          if (level <= deepest || level > deepest + 1) break;
          stack.push({ level, marker });
        }
      }
      let path = [num, ...stack.map((s) => s.marker)].join("/");
      if (markers.length === 0 && stack.length === 0) path = `${num}/intro`;
      const count = (seen.get(path) ?? 0) + 1;
      seen.set(path, count);
      if (count > 1) path = `${path}~${count}`;
      nodes.push({ path, kind: stack.length ? "clause" : "paragraph", text, level: Math.max(1, stack.length) });
    }
  }
  const edition = /<DATE>(\d{4}-\d{2}-\d{2})<\/DATE>/.exec(xml)?.[1];
  return {
    title,
    language: "en",
    nodes,
    links: [],
    editions: edition ? [{ label: "cfr_edition", value: edition }] : [],
    quality: nodes.length > 0 ? 1 : 0,
    normalizer: `cfr-xml@${NORMALIZER_VERSION}`,
  };
};

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const DROP = new Set(["script", "style", "noscript", "nav", "header", "footer", "form", "svg", "button", "iframe", "template", "select", "aside"]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const BLOCKS = new Set(["p", "li", "dd", "dt", "blockquote", "pre", "tr", "div", "section", "article", "td", "th", "figcaption", "caption", "address", "summary"]);

const findMain = (root: Element | { children: ChildNode[] }): Element | undefined => {
  let found: Element | undefined;
  const walk = (n: ChildNode) => {
    if (found || !isTag(n)) return;
    if (n.name === "main" || n.attribs.role === "main" || n.attribs.id === "main-content" || n.attribs.id === "content" || n.attribs.id === "main") {
      found = n;
      return;
    }
    n.children.forEach(walk);
  };
  root.children.forEach(walk);
  return found;
};

const hasBlockDescendant = (el: Element): boolean =>
  el.children.some((c) => isTag(c) && (BLOCKS.has(c.name) || HEADINGS.has(c.name) || c.name === "table" || c.name === "ul" || c.name === "ol" || hasBlockDescendant(c)));

export const normalizeHtml = (html: string, baseUrl?: string): NormalizedDoc => {
  const dom = parseDocument(html, { decodeEntities: true });
  const titleEl = (() => {
    let t: Element | undefined;
    const walk = (n: ChildNode) => {
      if (t || !isTag(n)) return;
      if (n.name === "title") t = n;
      else n.children.forEach(walk);
    };
    dom.children.forEach(walk);
    return t;
  })();
  const lang = (() => {
    const htmlEl = dom.children.find((c): c is Element => isTag(c) && c.name === "html");
    return htmlEl?.attribs.lang?.slice(0, 2) || "en";
  })();
  const links: Array<{ href: string; text: string }> = [];
  const allText: string[] = [];
  // Links anywhere on the page count for discovery, even in nav and footers.
  const linkWalk = (n: ChildNode) => {
    if (!isTag(n)) return;
    if (n.name === "a" && n.attribs.href && !n.attribs.href.startsWith("#") && !n.attribs.href.startsWith("javascript:") && !n.attribs.href.startsWith("mailto:")) {
      let href = n.attribs.href;
      try {
        href = baseUrl ? new URL(href, baseUrl).toString() : href;
      } catch {}
      links.push({ href, text: collapse(textOf(n)).slice(0, 200) });
    }
    n.children.forEach(linkWalk);
  };
  dom.children.forEach(linkWalk);

  const root = findMain(dom) ?? dom;
  const nodes: DocNode[] = [];
  const headingStack: Array<{ level: number; slug: string; text: string }> = [];
  const counters = new Map<string, number>();
  const sectionPath = () => (headingStack.length ? headingStack.map((h) => h.slug).join("/") : "body");

  const emit = (kind: DocNode["kind"], text: string, prefix: string) => {
    const base = sectionPath();
    const key = `${base}/${prefix}`;
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    nodes.push({ path: `${base}/${prefix}${n}`, kind, text, level: headingStack.length + 1 });
    allText.push(text);
  };

  const walk = (n: ChildNode) => {
    if (!isTag(n)) {
      return;
    }
    if (DROP.has(n.name)) return;
    if (HEADINGS.has(n.name)) {
      const level = Number(n.name[1]);
      const text = collapse(textOf(n));
      if (!text) return;
      while (headingStack.length && headingStack[headingStack.length - 1]!.level >= level) headingStack.pop();
      // Disambiguate repeated sibling headings.
      let s = slug(text);
      const siblingKey = `${sectionPath()}#${s}`;
      const dup = (counters.get(siblingKey) ?? 0) + 1;
      counters.set(siblingKey, dup);
      if (dup > 1) s = `${s}-${dup}`;
      headingStack.push({ level, slug: s, text });
      nodes.push({ path: sectionPath(), kind: "section", heading: text, text, level });
      allText.push(text);
      return;
    }
    if (n.name === "tr") {
      const cells = n.children.filter((c): c is Element => isTag(c) && (c.name === "td" || c.name === "th")).map((c) => collapse(textOf(c)));
      const text = cells.filter(Boolean).join(" | ");
      if (text) emit("table", text, "row");
      return;
    }
    if (BLOCKS.has(n.name) && !hasBlockDescendant(n)) {
      const text = collapse(textOf(n));
      if (text) emit(n.name === "li" ? "list_item" : "paragraph", text, n.name === "li" ? "li" : "p");
      return;
    }
    n.children.forEach(walk);
    // Loose text directly inside a container with block children.
    if (BLOCKS.has(n.name) || n.name === "body" || n.name === "main") {
      const loose = collapse(n.children.filter(isText).map((t) => t.data).join(" "));
      if (loose.length > 20) emit("paragraph", loose, "t");
    }
  };
  (root as { children: ChildNode[] }).children.forEach(walk);

  const full = allText.join("\n");
  return {
    title: titleEl ? collapse(textOf(titleEl)) : undefined,
    language: lang,
    nodes,
    links,
    editions: findEditions(full),
    quality: nodes.length > 0 ? 1 : 0,
    normalizer: `html@${NORMALIZER_VERSION}`,
  };
};

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

export const normalizePdf = async (bytes: Uint8Array): Promise<NormalizedDoc> => {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, verbosity: 0 });
  const pdf = await task.promise;
  const nodes: DocNode[] = [];
  const all: string[] = [];
  let title: string | undefined;
  try {
    const meta = await pdf.getMetadata();
    const info = meta.info as Record<string, unknown> | undefined;
    if (typeof info?.Title === "string" && info.Title.trim()) title = info.Title.trim();
  } catch {}
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    let line = "";
    const lines: string[] = [];
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== "string") continue;
      line += item.str;
      if (item.hasEOL) {
        lines.push(line);
        line = "";
      } else if (item.str && !item.str.endsWith(" ")) line += " ";
    }
    if (line.trim()) lines.push(line);
    // Blocks: runs of lines separated by blank lines, or one block per line when there are none.
    const blocks: string[] = [];
    let cur: string[] = [];
    for (const l of lines) {
      if (!l.trim()) {
        if (cur.length) blocks.push(collapse(cur.join(" ")));
        cur = [];
      } else cur.push(l);
    }
    if (cur.length) blocks.push(collapse(cur.join(" ")));
    nodes.push({ path: `page-${p}`, kind: "section", heading: `Page ${p}`, text: `Page ${p}`, level: 0 });
    blocks.forEach((b, i) => {
      if (!b) return;
      nodes.push({ path: `page-${p}/b${i + 1}`, kind: "paragraph", text: b, level: 1 });
      all.push(b);
    });
    // Fillable form fields (GCL-ING-02).
    const annotations = (await page.getAnnotations()) as Array<{ fieldType?: string; fieldName?: string; alternativeText?: string }>;
    annotations
      .filter((a) => a.fieldType && a.fieldName)
      .forEach((a, i) => {
        nodes.push({
          path: `page-${p}/field-${slug(a.fieldName!)}${i > 0 && nodes.some((n) => n.path === `page-${p}/field-${slug(a.fieldName!)}`) ? `-${i}` : ""}`,
          kind: "form_field",
          heading: a.fieldName,
          text: collapse(`${a.fieldName} (${a.fieldType})${a.alternativeText ? `: ${a.alternativeText}` : ""}`),
          level: 1,
        });
      });
  }
  const text = [title ?? "", ...all].join("\n");
  const charsPerPage = text.length / Math.max(1, pdf.numPages);
  await pdf.destroy();
  return {
    title,
    language: "en",
    nodes,
    links: [],
    editions: findEditions(text),
    // Little extractable text per page usually means a scan that needs OCR.
    quality: charsPerPage < 80 ? 0.2 : 0.95,
    normalizer: `pdfjs@${NORMALIZER_VERSION}${charsPerPage < 80 ? "+needs-ocr" : ""}`,
  };
};

// ---------------------------------------------------------------------------
// Federal Register API JSON
// ---------------------------------------------------------------------------

interface FrDoc {
  document_number: string;
  title: string;
  type: string;
  abstract?: string | null;
  publication_date?: string;
  effective_on?: string | null;
  comments_close_on?: string | null;
  html_url?: string;
  agencies?: Array<{ name?: string; raw_name?: string }>;
  action?: string | null;
  dates?: string | null;
}

export const normalizeFederalRegister = (json: string): NormalizedDoc => {
  const data = JSON.parse(json) as { results?: FrDoc[] };
  const results = data.results ?? [];
  const nodes: DocNode[] = results.map((d) => ({
    path: `fr/${d.document_number}`,
    kind: "section",
    heading: d.title,
    text: collapse(
      [
        `${d.type}: ${d.title}`,
        d.action ? `Action: ${d.action}` : "",
        d.agencies?.length ? `Agencies: ${d.agencies.map((a) => a.name ?? a.raw_name).join("; ")}` : "",
        d.publication_date ? `Published ${d.publication_date}.` : "",
        d.effective_on ? `Effective ${d.effective_on}.` : "",
        d.comments_close_on ? `Comments close ${d.comments_close_on}.` : "",
        d.dates ?? "",
        d.abstract ?? "",
      ]
        .filter(Boolean)
        .join(" "),
    ),
    level: 0,
  }));
  return {
    title: "Federal Register documents",
    language: "en",
    nodes,
    links: results.filter((d) => d.html_url).map((d) => ({ href: d.html_url!, text: d.title })),
    editions: [],
    quality: 1,
    normalizer: `federal-register@${NORMALIZER_VERSION}`,
    records: results.map((d) => ({ ...d })),
  };
};

// ---------------------------------------------------------------------------
// Plain text (manual uploads)
// ---------------------------------------------------------------------------

export const normalizeText = (text: string): NormalizedDoc => {
  const blocks = text.split(/\n\s*\n/).map(collapse).filter(Boolean);
  return {
    language: "en",
    nodes: blocks.map((b, i) => ({ path: `b${i + 1}`, kind: "paragraph", text: b, level: 1 })),
    links: [],
    editions: findEditions(text),
    quality: 1,
    normalizer: `text@${NORMALIZER_VERSION}`,
  };
};

// ---------------------------------------------------------------------------
// eCFR amendment history (versions API)
// ---------------------------------------------------------------------------

export const normalizeEcfrVersions = (json: string): NormalizedDoc => {
  const data = JSON.parse(json) as { content_versions?: Array<Record<string, unknown>> };
  const versions = data.content_versions ?? [];
  return {
    title: "eCFR amendment history",
    language: "en",
    nodes: versions.map((v) => ({
      path: `v/${String(v.date)}/${String(v.identifier)}`,
      kind: "section" as const,
      heading: collapse(String(v.name ?? v.identifier)),
      text: collapse(`${String(v.date)}: ${v.removed ? "removed" : v.substantive ? "substantive amendment" : "editorial amendment"} of ${String(v.name ?? v.identifier)}`),
      level: 0,
    })),
    links: [],
    editions: [],
    quality: 1,
    normalizer: `ecfr-versions@${NORMALIZER_VERSION}`,
    records: versions,
  };
};

export const normalize = async (
  bytes: Uint8Array,
  contentType: string,
  hint: { format?: string; method?: string; url?: string },
): Promise<NormalizedDoc> => {
  const ct = contentType.toLowerCase();
  const asText = () => Buffer.from(bytes).toString("utf8");
  if (hint.method === "ecfr_versions") return normalizeEcfrVersions(asText());
  if (hint.method === "federal_register") return normalizeFederalRegister(asText());
  if (ct.includes("pdf") || hint.format === "pdf" || Buffer.from(bytes.slice(0, 5)).toString() === "%PDF-") return normalizePdf(bytes);
  if (ct.includes("html") || hint.format === "html") return normalizeHtml(asText(), hint.url);
  if (ct.includes("xml")) return normalizeEcfrXml(asText());
  return normalizeText(asText());
};

/** All the text of a document, with node boundaries, for prompts and quote search. */
export const docText = (doc: NormalizedDoc, maxChars = Infinity): string => {
  const out: string[] = [];
  let len = 0;
  for (const n of doc.nodes) {
    const line = `[${n.path}] ${n.text}`;
    if (len + line.length > maxChars) break;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n");
};
