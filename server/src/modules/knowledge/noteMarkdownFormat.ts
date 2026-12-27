import { noteChildren } from "@rainver/reader-document";
import { NoteDate } from "@rainver/protocol";
import { isMap, parseDocument, stringify } from "yaml";
import { HttpError, objectValue } from "../routeUtils/common.js";
import { allowedNoteHref } from "./noteBodyValidation.js";
import { readNoteMarkdown } from "./noteMarkdownReader.js";
import { pmBlockText } from "./noteDocument.js";

type Node = Record<string, unknown>;
type Link = (href: string, label: string) => string | null;

export function markdownFrontMatter(source: string) {
  const body = source.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const header = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(body);
  if (!header) return { metadata: {}, body };
  if (header[1]!.length > 32 * 1024) throw new HttpError(422, "Markdown front matter exceeds 32 KiB");
  const yaml = parseDocument(header[1]!, { schema: "core", uniqueKeys: true });
  if (!isMap(yaml.contents)) return { metadata: {}, body };
  if (yaml.errors.length || yaml.warnings.length) throw new HttpError(422, "Invalid YAML front matter");
  try {
    return { metadata: objectValue(yaml.toJS({ maxAliasCount: 0 })), body: body.slice(header[0].length) };
  } catch {
    throw new HttpError(422, "Unsupported YAML front matter");
  }
}

const paragraph = (text: string): Node => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const linkedParagraph = (label: string, href: string): Node =>
  ({ type: "paragraph", content: [{ type: "text", text: label || href, marks: [{ type: "link", attrs: { href } }] }] });
const markdownText = (value: string) => value.replace(/[\\`*_~\[\]<>|$]/g, "\\$&");
const destination = (value: string) => "<" + value.replace(/[\s<>\\]/g, character => encodeURIComponent(character)) + ">";
const isMedia = (node: Node) => node.type === "image" || node.type === "noteAttachment";
const mediaLabel = (node: Node) => String(objectValue(node.attrs).alt || objectValue(node.attrs).name || "Image");

export function importMarkdownBody(body: string, links: Link,
  media: (href: string, label: string, image: boolean) => Node | null, depth = 0, warnings = new Set<string>()): Node {
  if (depth > 12) throw new HttpError(422, "Markdown nesting exceeds the import limit");
  const parsed = readNoteMarkdown(body);
  const parseInner = (text: string) => importMarkdownBody(text, links, media, depth + 1, warnings);
  function textNodes(node: Node): Node[] {
    if (typeof node.text !== "string") return [node];
    const marks = Array.isArray(node.marks) ? node.marks : [];
    const link = marks.find(mark => mark.type === "link");
    const href = link?.attrs?.href;
    const current = typeof href === "string" && allowedNoteHref(href)
      ? marks.map(mark => mark === link ? { ...mark, attrs: { href: links(href, node.text as string) ?? href } } : mark)
      : marks.filter(mark => mark !== link);
    if (href && !allowedNoteHref(href)) warnings.add("Unsupported link protocol; kept link label");
    const out: Node[] = [];
    const text = (value: string, applied = current) => {
      if (value) out.push({ type: "text", text: value, ...(applied.length ? { marks: applied } : {}) });
    };
    let start = 0;
    for (const match of node.text.matchAll(parsed.marker)) {
      text(node.text.slice(start, match.index));
      const item = parsed.entries[Number(match[1])]!;
      if (item.type === "math") out.push({ type: "inlineMath", attrs: { latex: item.latex } });
      else if (item.type === "code") text(item.text, [...current, { type: "code" }]);
      else if (item.type === "literal") text(item.text);
      else if (item.image) {
        const embedded = media(item.target, item.label, true);
        if (embedded) out.push(embedded);
        else text("!" + item.target);
      } else {
        const target = links(item.target, item.label);
        if (target) text(item.label, [...current, { type: "link", attrs: { href: target } }]);
        else text(item.target);
      }
      start = match.index + match[0].length;
    }
    text(node.text.slice(start));
    return out;
  }
  function convert(node: Node): Node[] {
    const children = noteChildren(node);
    const attrs = objectValue(node.attrs);
    if (node.type === "image") {
      const src = String(attrs.src ?? ""), alt = String(attrs.alt ?? "");
      if (!allowedNoteHref(src)) {
        warnings.add("Embedded or unsupported image; kept image label");
        return [paragraph(alt || "Image")];
      }
      return [media(src, alt, true) ?? linkedParagraph(alt, src)];
    }
    if (node.type === "paragraph" && children.length === 1) {
      const child = children[0]!, marks = Array.isArray(child.marks) ? child.marks : [];
      const href = marks.find(mark => mark.type === "link")?.attrs?.href;
      if (typeof href === "string") {
        const attachment = media(href, String(child.text ?? ""), false);
        if (attachment) {
          if (child.text === objectValue(attachment.attrs).name) return [attachment];
          const caption = { ...child };
          const captionMarks = marks.filter(mark => mark.type !== "link");
          if (captionMarks.length) caption.marks = captionMarks;
          else delete caption.marks;
          return [{ ...node, content: textNodes(caption) }, attachment];
        }
      }
    }
    if (node.type === "paragraph") {
      const attachments = children.flatMap(child => {
        const link = Array.isArray(child.marks) && child.marks.find(mark => mark.type === "link");
        const href = link && link.attrs?.href;
        if (typeof href !== "string") return [];
        const attachment = media(href, String(child.text ?? ""), false);
        return attachment ? [attachment] : [];
      });
      const blocks: Node[] = [];
      let inline: Node[] = [];
      for (const child of children.flatMap(convert)) {
        if (isMedia(child)) {
          if (inline.length) blocks.push({ ...node, content: inline });
          inline = [];
          blocks.push(child);
        } else inline.push(child);
      }
      if (inline.length || !blocks.length) blocks.push({ ...node, content: inline });
      return [...blocks, ...attachments];
    }
    if (node.type === "heading") {
      const content = children.flatMap(convert);
      const images = content.filter(isMedia);
      if (!images.length) return children.length ? [{ ...node, content }] : [node];
      const inline = content.filter(child => !isMedia(child));
      return [{ ...node, content: inline.length ? inline : [{ type: "text", text: images.map(mediaLabel).join(" ") }] }, ...images];
    }
    if (node.type === "text") return textNodes(node);
    if (node.type === "codeBlock") {
      const code = children.map(child => child.text ?? "").join("");
      if (attrs.language === "math" && code.length <= 4000) return [{ type: "blockMath", attrs: { latex: code } }];
      if (attrs.language === "math") warnings.add("Oversized equation kept as code");
      if (attrs.language === "rainver-table") {
        const cells: unknown = JSON.parse(code);
        if (!Array.isArray(cells) || !cells.length || cells.some(row => !Array.isArray(row) || !row.length)) {
          throw new HttpError(422, "Invalid Markdown table");
        }
        return [{ type: "table", content: cells.map((row: unknown[]) => ({ type: "tableRow", content: row.map(cell => {
          const { header, body, colspan, rowspan, colwidth } = objectValue(cell);
          if (typeof body !== "string") throw new HttpError(422, "Invalid Markdown table cell");
          const blocks = noteChildren(parseInner(body));
          return { type: header ? "tableHeader" : "tableCell",
            ...(colspan || rowspan || colwidth ? { attrs: { ...(colspan ? { colspan } : {}), ...(rowspan ? { rowspan } : {}), ...(colwidth ? { colwidth } : {}) } } : {}),
            content: blocks.length ? blocks : [paragraph("")] };
        }) })) }];
      }
      if (attrs.language === "rainver-details") {
        const [title, ...rest] = code.split("\n");
        const inner = noteChildren(parseInner(rest.join("\n")));
        const titleBlocks = noteChildren(parseInner(title ?? ""));
        const summaryBlocks = titleBlocks.filter(block => block.type === "paragraph" || block.type === "heading");
        const moved = titleBlocks.filter(block => !summaryBlocks.includes(block));
        const summary = summaryBlocks.flatMap(noteChildren);
        if (!summary.length && moved.length) {
          const label = moved.map(block => isMedia(block) ? mediaLabel(block) : pmBlockText(block)).filter(Boolean).join(" ");
          if (label) summary.push({ type: "text", text: label });
        }
        inner.unshift(...moved);
        return [{ type: "details", content: [{ type: "detailsSummary", content: summary },
          { type: "detailsContent", content: inner.length ? inner : [paragraph("")] }] }];
      }
      return [node];
    }
    if (node.type === "bulletList") {
      const lists: Node[] = [];
      for (const item of children) {
        const blocks = noteChildren(item).flatMap(convert);
        if (blocks[0]?.type !== "paragraph") blocks.unshift(paragraph(""));
        const first = noteChildren(blocks[0]!)[0];
        const task = typeof first?.text === "string" && /^\[([ xX])\](?:\s+|$)/.exec(first.text);
        let itemNode: Node = { type: "listItem", content: blocks };
        if (task && first) {
          first.text = (first.text as string).slice(task[0].length);
          const inlines = noteChildren(blocks[0]!);
          const last = inlines.at(-1);
          const due = typeof last?.text === "string" && /(?:^|\s)📅\s*(\d{4}-\d{2}-\d{2})\s*$/.exec(last.text);
          const dueOn = due && NoteDate.safeParse(due[1]).success ? due[1] : null;
          if (due && dueOn && last) last.text = (last.text as string).slice(0, due.index);
          blocks[0]!.content = inlines.filter(inline => inline.type !== "text" || inline.text);
          itemNode = { type: "taskItem", attrs: { checked: task[1] !== " ", dueOn }, content: blocks };
        }
        const type = task ? "taskList" : "bulletList";
        let target = lists.at(-1);
        if (target?.type !== type) {
          target = { type, content: [] };
          lists.push(target);
        }
        (target.content as Node[]).push(itemNode);
      }
      return lists;
    }
    if (node.type === "blockquote") {
      const blocks = children.flatMap(convert);
      const first = blocks[0]?.type === "paragraph" ? noteChildren(blocks[0])[0] : undefined;
      const marker = typeof first?.text === "string" && /^\[!(NOTE|INFO|TIP|SUCCESS|WARNING|CAUTION|DANGER|IMPORTANT)\]\s*/i.exec(first.text);
      if (marker && first) {
        first.text = (first.text as string).slice(marker[0].length);
        const firstContent = noteChildren(blocks[0]!).filter(inline => inline.type !== "text" || inline.text);
        if (firstContent[0]?.type === "hardBreak" || firstContent[0]?.text === " ") firstContent.shift();
        if (firstContent.length) blocks[0]!.content = firstContent;
        else if (blocks.length > 1) blocks.shift();
        else blocks[0]!.content = [];
        const tone = { TIP: "success", SUCCESS: "success", WARNING: "warning", CAUTION: "danger", DANGER: "danger" }[marker[1]!.toUpperCase()] ?? "info";
        return [{ type: "noteCallout", attrs: { tone }, content: blocks }];
      }
      return [{ ...node, content: blocks }];
    }
    if (!children.length) return [node];
    const content = children.flatMap(convert);
    if (node.type === "listItem" && content[0]?.type !== "paragraph") content.unshift(paragraph(""));
    return [{ ...node, content }];
  }
  if (parsed.truncated) throw new HttpError(422, "Markdown document has too many elements");
  return convert(parsed.document as unknown as Node)[0] ?? { type: "doc", content: [] };
}

type ExportRefs = {
  link: Link;
  media: (attrs: Node, image: boolean) => string | null;
  warnings: Set<string>;
};

export function exportMarkdownDocument(metadata: Node, doc: Node, refs: ExportRefs) {
  function render(node: Node): string {
    const attrs = objectValue(node.attrs), children = noteChildren(node);
    const inline = () => children.map(render).join("");
    const blocks = () => children.map(render).join("\n\n");
    switch (node.type) {
      case "doc": case "detailsContent": return blocks();
      case "paragraph": case "detailsSummary":
        return inline().replace(/^( {0,3})(?=(?:#{1,6}(?:[ \t]|$)|[-+=](?:[ \t]|[-+=]*$)))/gm, "$1\\")
          .replace(/^( {0,3}\d{1,9})([.)])(?=[ \t]|$)/gm, "$1\\$2");
      case "heading": return "#".repeat(Number(attrs.level ?? 1)) + " " + inline();
      case "horizontalRule": return "---";
      case "hardBreak": return "  \n";
      case "blockquote": return blocks().split("\n").map(line => "> " + line).join("\n");
      case "noteCallout": return "> [!" + ({ success: "TIP", warning: "WARNING", danger: "CAUTION" }[String(attrs.tone)] ?? "NOTE") + "]\n" +
        blocks().split("\n").map(line => "> " + line).join("\n");
      case "bulletList": case "orderedList": case "taskList":
        return children.map((item, index) => {
          const attrs = objectValue(item.attrs), content = noteChildren(item);
          const prefix = node.type === "orderedList" ? String(Number(objectValue(node.attrs).start ?? 1) + index) + ". " : "- ";
          const checkbox = node.type === "taskList" ? (attrs.checked ? "[x] " : "[ ] ") : "";
          const first = (content[0] ? render(content[0]) : "") + (attrs.dueOn ? " 📅 " + String(attrs.dueOn) : "");
          return prefix + checkbox + [first, ...content.slice(1).map(render)].join("\n\n").replaceAll("\n", "\n" + " ".repeat(prefix.length));
        }).join("\n");
      case "text": {
        const raw = String(node.text ?? "");
        let text = markdownText(raw);
        const marks = Array.isArray(node.marks) ? node.marks : [];
        for (const mark of [...marks.filter(mark => mark.type !== "link"), ...marks.filter(mark => mark.type === "link")]) {
          if (mark.type === "link") {
            const href = refs.link(String(mark.attrs?.href ?? ""), raw);
            text = href ? "[" + text + "](" + destination(href) + ")" : "[Related note unavailable]";
          } else if (mark.type === "code") text = fence(raw, "`") + " " + raw + " " + fence(raw, "`");
          else if (mark.type === "bold" || mark.type === "italic" || mark.type === "strike") {
            const delimiter = mark.type === "bold" ? "**" : mark.type === "italic" ? "*" : "~~";
            text = text.replace(/^(\s*)(\S(?:.*?\S)?)(\s*)$/s, "$1" + delimiter + "$2" + delimiter + "$3");
          }
          else refs.warnings.add(String(mark.type));
        }
        return text;
      }
      case "codeBlock": return fenced(children.map(child => child.text ?? "").join(""), String(attrs.language ?? ""));
      case "inlineMath": return "$" + String(attrs.latex ?? "") + "$";
      case "blockMath": return fenced(String(attrs.latex ?? ""), "math");
      case "noteDate": return String(attrs.date ?? "");
      case "details": return fenced(children.map(render).join("\n"), "rainver-details");
      case "table": {
        const cells = children.map(row => noteChildren(row));
        const width = cells[0]?.length ?? 0;
        if (!width) { refs.warnings.add("empty table"); return ""; }
        const simple = cells.every((row, index) => row.length === width && row.every(cell => {
          const values = noteChildren(cell), shape = objectValue(cell.attrs);
          return cell.type === (index === 0 ? "tableHeader" : "tableCell") &&
            Number(shape.colspan ?? 1) === 1 && Number(shape.rowspan ?? 1) === 1 && !shape.colwidth &&
            values.length === 1 && values[0]?.type === "paragraph" && !noteChildren(values[0]).some(child => child.type === "hardBreak");
        }));
        if (!simple) return fenced(JSON.stringify(cells.map(row => row.map(cell => {
          const { colspan, rowspan, colwidth } = objectValue(cell.attrs);
          return { header: cell.type === "tableHeader", colspan, rowspan, colwidth, body: noteChildren(cell).map(render).join("\n\n") };
        }))), "rainver-table");
        const row = (content: string[]) => "| " + content.join(" | ") + " |";
        const renderRow = (content: Node[]) => row(content.map(cell => render(noteChildren(cell)[0]!).replace(/(?<!\\)\|/g, "\\|")));
        return [renderRow(cells[0]!), row(Array.from({ length: width }, () => "---")), ...cells.slice(1).map(renderRow)].join("\n");
      }
      case "image": case "noteAttachment": {
        const image = node.type === "image";
        const label = String(attrs.alt ?? attrs.name ?? (image ? "Image" : "Attachment"));
        const path = refs.media(attrs, image);
        if (path) return (image ? "!" : "") + "[" + markdownText(label) + "](" + destination(path) + ")";
        refs.warnings.add("unavailable attachment");
        return markdownText(label);
      }
      case "notePointer": case "noteBlockReference": {
        const href = refs.link("/spaces/" + String(attrs.spaceId ?? "") + "/knowledge/notes/" + String(attrs.noteId ?? ""), "Related note");
        if (node.type === "noteBlockReference" || attrs.version != null || attrs.sourceBlockId) refs.warnings.add("pinned note reference");
        return href ? "[Related note](" + destination(href) + ")" : "[Related note unavailable]";
      }
      default:
        refs.warnings.add(String(node.type));
        return markdownText(pmBlockText(node) || String(attrs.label ?? attrs.title ?? "[" + String(node.type) + "]"));
    }
  }
  return "---\n" + stringify(metadata, { lineWidth: 0 }) + "---\n\n" + render(doc) + "\n";
}

function fence(content: string, char: string, minimum = 1) {
  return char.repeat(Math.max(minimum, ...Array.from(content.matchAll(new RegExp(char + "+", "g")), match => match[0].length + 1)));
}

function fenced(content: string, language: string) {
  const delimiter = fence(content, "`", 3);
  return delimiter + language.replace(/[^a-z0-9_+-]/gi, "") + "\n" + content + "\n" + delimiter;
}
