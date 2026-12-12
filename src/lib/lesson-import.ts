/**
 * Turns an uploaded Word (.docx) or PDF file into lessons.
 *
 * 1. The file becomes a list of blocks: headings (or heading-like lines) and Markdown body blocks.
 *    Word keeps lists, bold, italics, links and tables; PDF keeps text only.
 * 2. Headings are grouped into "levels": Word heading styles (h1, h2…), numbered titles
 *    ("1.", "1.2", "1.2.1") and short all-bold lines. Each level is one way to split the file.
 * 3. For each way, the file is cut into lessons at those headings; deeper headings stay inside a
 *    lesson as subheadings. The admin picks a way in the preview, then edits before importing.
 */
import mammoth from "mammoth";
import { HTMLElement, Node, NodeType, parse } from "node-html-parser";
import { extractText, getDocumentProxy } from "unpdf";

/**
 * h1–h6: Word heading styles. n1, n2…: typed section numbers ("1.", "1.2"). b: other bold titles.
 * nL: a bold title in a Word auto-numbered list; Word's numbers are lost, so it joins every numbered split.
 */
type HeadingKey = `h${number}` | `n${number}` | "nL" | "b";

type Block = { kind: "heading"; key: HeadingKey; title: string } | { kind: "body"; md: string };

export interface DraftLesson {
  title: string;
  body: string;
}

export interface SplitOption {
  key: string;
  label: string;
  lessons: DraftLesson[];
}

export interface ImportPreview {
  source: "docx" | "pdf";
  words: number;
  options: SplitOption[];
  suggested: string | null;
  warnings: string[];
}

// Section numbers are short ("1", "1.2", "12.3"); "100 universities…" is a sentence, not section 100.
const NUMBERED = /^(\d{1,2}(?:\.\d{1,2})*)(?![\d,])\.?\s*(?=\S)/;
const MAX_TITLE = 160;

const wordsIn = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** A heading's text without its section number and trailing colon, e.g. "1.2Understanding X:" → "Understanding X". */
function cleanTitle(text: string) {
  return text
    .replace(/\*\*|__/g, "")
    .replace(NUMBERED, "")
    .replace(/[:\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** "1." → n1, "1.2" → n2, "1.2.3" → n3. */
function numberedKey(text: string): HeadingKey | null {
  const m = NUMBERED.exec(text.replace(/\*\*/g, ""));
  if (!m) return null;
  return `n${m[1]!.split(".").length}` as HeadingKey;
}

/** A short line with no full stop at the end: what section titles look like. */
const looksLikeTitle = (text: string) => {
  const t = text.replace(/\*\*/g, "").trim();
  return t.length > 0 && t.length <= MAX_TITLE && !/[.;,]$/.test(t) && wordsIn(t) <= 20;
};

/* ───────── Word ───────── */

function inline(node: Node): string {
  if (node.nodeType === NodeType.TEXT_NODE) return (node as unknown as { text: string }).text.replace(/\s+/g, " ");
  if (!(node instanceof HTMLElement)) return "";
  const inner = node.childNodes.map(inline).join("");
  switch (node.tagName) {
    case "STRONG":
    case "B":
      return inner.trim() ? `**${inner.trim()}**${/\s$/.test(inner) ? " " : ""}` : inner;
    case "EM":
    case "I":
      return inner.trim() ? `*${inner.trim()}*${/\s$/.test(inner) ? " " : ""}` : inner;
    case "A": {
      const href = node.getAttribute("href") ?? "";
      return /^https?:\/\//.test(href) && inner.trim() ? `[${inner.trim()}](${href})` : inner;
    }
    case "BR":
      return " ";
    case "IMG":
      return "";
    default:
      return inner;
  }
}

/** Tidies the Markdown of one block: joins split bold runs and squeezes spaces. */
const tidy = (md: string) =>
  md
    .replace(/\*\*\s*\*\*/g, "")
    .replace(/\*\*(\s+)/g, "$1**")
    .replace(/ {2,}/g, " ")
    .trim();

/** Bold all the way through, e.g. "**What is a PhD?**". */
const isAllBold = (md: string) => /^\*\*[^*]+\*\*$/.test(md);

function listToMd(list: HTMLElement, depth: number): string {
  const ordered = list.tagName === "OL";
  const lines: string[] = [];
  let n = 1;
  for (const li of list.childNodes) {
    if (!(li instanceof HTMLElement) || li.tagName !== "LI") continue;
    const own = li.childNodes.filter((c) => !(c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")));
    const text = tidy(own.map(inline).join(""));
    if (text) lines.push(`${"   ".repeat(depth)}${ordered ? `${n++}.` : "-"} ${text}`);
    for (const sub of li.childNodes) {
      if (sub instanceof HTMLElement && (sub.tagName === "UL" || sub.tagName === "OL")) lines.push(listToMd(sub, depth + 1));
    }
  }
  return lines.join("\n");
}

function tableToMd(table: HTMLElement): string {
  const rows = table.querySelectorAll("tr").map((tr) =>
    tr
      .querySelectorAll("td, th")
      .map((cell) => tidy(cell.childNodes.map((c) => (c instanceof HTMLElement && ["P", "LI"].includes(c.tagName) ? `${inline(c)} ` : inline(c))).join("")).replace(/\|/g, "/")),
  );
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (!width) return "";
  const pad = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].join(" | ")} |`;
  return [pad(rows[0]!), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(pad)].join("\n");
}

/** A list's items, looking through items that hold nothing but another list. */
function leafItems(list: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const li of list.childNodes) {
    if (!(li instanceof HTMLElement) || li.tagName !== "LI") continue;
    const own = li.childNodes.filter((c) => !(c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")));
    const nested = li.childNodes.filter((c) => c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL")) as HTMLElement[];
    if (!tidy(own.map(inline).join("")) && nested.length) for (const n of nested) out.push(...leafItems(n));
    else out.push(li);
  }
  return out;
}

function htmlToBlocks(html: string): Block[] {
  const blocks: Block[] = [];
  const walk = (el: HTMLElement) => {
    for (const node of el.childNodes) {
      if (!(node instanceof HTMLElement)) continue;
      const tag = node.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const title = tidy(inline(node)).replace(/\*\*/g, "");
        if (title) blocks.push({ kind: "heading", key: numberedKey(title) ?? (`h${tag[1]}` as HeadingKey), title });
      } else if (tag === "P") {
        const md = tidy(inline(node));
        if (!md) continue;
        // A short, fully bold paragraph is a title in documents that don't use heading styles.
        if (isAllBold(md) && looksLikeTitle(md)) {
          blocks.push({ kind: "heading", key: numberedKey(md) ?? "b", title: md.replace(/\*\*/g, "") });
        } else {
          blocks.push({ kind: "body", md });
        }
      } else if (tag === "UL" || tag === "OL") {
        // A list whose items are all bold titles: Word's auto-numbered section headings come out like this.
        // Word sometimes wraps them in extra list layers (<ul><li><ol><li>…), so look through those first.
        const items = leafItems(node);
        const texts = items.map((li) => tidy(inline(li)));
        const allTitles =
          items.length > 0 &&
          items.every((li, i) => isAllBold(texts[i]!) && looksLikeTitle(texts[i]!) && !li.querySelector("ul, ol"));
        if (allTitles) {
          for (const t of texts) blocks.push({ kind: "heading", key: numberedKey(t) ?? "nL", title: t.replace(/\*\*/g, "") });
        } else {
          const md = listToMd(node, 0);
          if (md) blocks.push({ kind: "body", md });
        }
      } else if (tag === "TABLE") {
        const md = tableToMd(node);
        if (md) blocks.push({ kind: "body", md });
      } else {
        walk(node);
      }
    }
  };
  walk(parse(html));
  return blocks;
}

async function docxToBlocks(buffer: Buffer) {
  const result = await mammoth.convertToHtml({ buffer });
  return htmlToBlocks(result.value);
}

/* ───────── PDF ───────── */

const BULLET = /^[•▪▫◦●○■□➢➤►✓✔❖\-–*]\s+/;
const PAGE_FOOTER = /^(page\s*\|?\s*\d+|\d+)$/i;

/** PDF text keeps no structure, so lines are rebuilt into paragraphs, bullets and title-like lines. */
async function pdfToBlocks(buffer: Buffer) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: false });
  const lines = text.flatMap((page) => page.split("\n")).map((l) => l.replace(/\s+/g, " ").trim());
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: "body", md: para.join(" ") });
    if (list.length) blocks.push({ kind: "body", md: list.map((l) => `- ${l}`).join("\n") });
    para = [];
    list = [];
  };
  for (const line of lines) {
    if (!line || PAGE_FOOTER.test(line)) {
      flush();
      continue;
    }
    // In PDFs, table rows start with bare numbers ("13 Italy …"): a single-level section number needs its dot ("1. What…").
    let key = numberedKey(line);
    if (key === "n1" && !/^\d{1,2}\.\s/.test(line)) key = null;
    const shouting = line.length > 3 && line === line.toUpperCase() && /[A-Z]/.test(line);
    if ((key || shouting) && looksLikeTitle(line) && !para.length) {
      flush();
      blocks.push({ kind: "heading", key: key ?? "b", title: line });
    } else if (BULLET.test(line)) {
      if (para.length) flush();
      list.push(line.replace(BULLET, ""));
    } else if (list.length && !/[.:?!]$/.test(list[list.length - 1]!)) {
      list[list.length - 1] += ` ${line}`;
    } else {
      if (list.length) flush();
      para.push(line);
      if (/[.?!:]$/.test(line) && line.length < 60) flush();
    }
  }
  flush();
  return blocks;
}

/* ───────── Splitting ───────── */

const rank = (key: HeadingKey) => (key === "b" ? 100 : key === "nL" ? 0 : Number(key.slice(1)));
const family = (key: HeadingKey) => key[0] as "h" | "n" | "b";

/** Cuts the blocks into lessons at every heading `splits` accepts; other headings become "##" inside. */
function cut(blocks: Block[], splits: (key: HeadingKey) => boolean): DraftLesson[] {
  const lessons: { title: string; parts: string[] }[] = [];
  const intro: string[] = [];
  for (const block of blocks) {
    if (block.kind === "heading" && splits(block.key)) {
      lessons.push({ title: cleanTitle(block.title) || "Untitled lesson", parts: [] });
      continue;
    }
    const md = block.kind === "heading" ? `## ${block.title.replace(/[:\s]+$/, "")}` : block.md;
    (lessons.length ? lessons[lessons.length - 1]!.parts : intro).push(md);
  }
  // Text before the first lesson heading: keep it as an introduction if it's more than a title line or two.
  const introText = intro.filter((p) => !p.startsWith("## "));
  if (wordsIn(introText.join(" ")) > 40) lessons.unshift({ title: "Introduction", parts: intro });
  return lessons
    .map((l) => ({ title: l.title.slice(0, 200), body: l.parts.join("\n\n").trim() + "\n" }))
    .filter((l) => l.body.trim() || l.title);
}

function splitOptions(blocks: Block[]): { options: SplitOption[]; suggested: string | null } {
  const keys = [...new Set(blocks.flatMap((b) => (b.kind === "heading" ? [b.key] : [])))];
  const candidates: SplitOption[] = [];
  const labelFor = (key: HeadingKey) =>
    key === "b"
      ? "Every bold title"
      : family(key) === "h"
        ? `Heading ${key.slice(1)}${rank(key) > 1 ? ` (and above)` : ""}`
        : key === "n1"
          ? `Main sections (1, 2, 3…)`
          : `Sub-sections (${["1.1", "1.1.1", "1.1.1.1"][rank(key) - 2] ?? "deeper"})`;

  for (const key of keys) {
    if (key === "nL") continue; // never its own option; it joins the numbered ones
    const f = family(key);
    const lessons = cut(blocks, (k) =>
      key === "b" ? true : family(k) === f && (k === "nL" || rank(k) <= rank(key)),
    );
    if (lessons.length >= 2) candidates.push({ key, label: labelFor(key), lessons });
  }
  // Drop options that give exactly the same lessons as one already listed.
  const seen = new Set<string>();
  const options = candidates
    .sort((a, b) => (family(a.key as HeadingKey) + rank(a.key as HeadingKey)).localeCompare(family(b.key as HeadingKey) + rank(b.key as HeadingKey)))
    .filter((o) => {
      const sig = o.lessons.map((l) => l.title).join("|");
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    })
    .map((o) => ({ ...o, label: `${o.label}: ${o.lessons.length} lessons` }));

  // Suggest the option closest to a comfortable 6–15 lessons, preferring numbered sections, then headings.
  const score = (o: SplitOption) => {
    const n = o.lessons.length;
    // Too few lessons (one giant lesson) is worse than a few too many.
    const distance = n < 6 ? (6 - n) * 4 : n > 15 ? n - 15 : 0;
    const pref = family(o.key as HeadingKey) === "n" ? 0 : family(o.key as HeadingKey) === "h" ? 0.5 : 1;
    return distance * 2 + pref;
  };
  const suggested = [...options].sort((a, b) => score(a) - score(b))[0]?.key ?? null;
  return { options, suggested };
}

/** Converts an uploaded file into lesson options for the admin to review. */
export async function previewLessonImport(file: { buffer: Buffer; originalname: string; mimetype: string }): Promise<ImportPreview> {
  const name = file.originalname.toLowerCase();
  const source = name.endsWith(".pdf") || file.mimetype === "application/pdf" ? "pdf" : name.endsWith(".docx") ? "docx" : null;
  if (!source) throw new Error("UNSUPPORTED");
  const blocks = source === "docx" ? await docxToBlocks(file.buffer) : await pdfToBlocks(file.buffer);
  const words = wordsIn(blocks.map((b) => (b.kind === "heading" ? b.title : b.md)).join(" "));
  const warnings: string[] = [];
  if (source === "pdf") {
    warnings.push("PDFs keep only the text: tables, links and most formatting are lost. A Word (.docx) version of the same file gives much better lessons.");
  }
  if (!words) warnings.push("No text was found in this file. If it's a scanned PDF, it needs to be a text document instead.");

  const { options, suggested } = splitOptions(blocks);
  if (!options.length && words) {
    // No usable headings: offer the whole file as one lesson.
    const body = blocks.map((b) => (b.kind === "heading" ? `## ${b.title}` : b.md)).join("\n\n").trim() + "\n";
    options.push({ key: "all", label: "Whole file as one lesson", lessons: [{ title: cleanTitle(name.replace(/\.(docx|pdf)$/, "")), body }] });
    warnings.push("No section headings were found, so the file is one lesson. Split it by editing, or add numbered or bold section titles to the document.");
  }
  return { source, words, options, suggested: suggested ?? options[0]?.key ?? null, warnings };
}
