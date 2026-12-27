import { randomUUID } from "node:crypto";
import { makeMarkdownReader } from "@rainver/reader-document";
import { allowedNoteHref } from "./noteBodyValidation.js";

type Inline =
  | { type: "math"; latex: string }
  | { type: "wiki"; target: string; label: string; image: boolean }
  | { type: "code"; text: string }
  | { type: "literal"; text: string };

type Environment = { marker: string; entries: Inline[] };

function remember(env: Environment, value: Inline) {
  return env.marker + (env.entries.push(value) - 1) + env.marker;
}

/** The Reader's standard conversion continues to see ordinary tokens. Note
 * syntax is captured during tokenization, before Markdown consumes any of it. */
const read = makeMarkdownReader(parser => {
  parser.validateLink = href => allowedNoteHref(href) || /^data:/i.test(href);

  parser.block.ruler.before("reference", "note_footnote", (state, start, _end, silent) => {
    const from = state.bMarks[start]! + state.tShift[start]!;
    const line = state.src.slice(from, state.eMarks[start]);
    if (!/^\[\^[^\]\n]+\]:/.test(line)) return false;
    if (silent) return true;
    state.push("paragraph_open", "p", 1);
    const inline = state.push("inline", "", 0);
    inline.content = remember(state.env, { type: "literal", text: line });
    inline.children = [];
    state.push("paragraph_close", "p", -1);
    state.line = start + 1;
    return true;
  });

  const lineBreak = /<br[ \t]*\/?>/iy;
  parser.inline.ruler.before("html_inline", "note_table_break", (state, silent) => {
    if (state.src[state.pos] !== "<") return false;
    lineBreak.lastIndex = state.pos;
    const match = lineBreak.exec(state.src);
    if (!match || lineBreak.lastIndex > state.posMax) return false;
    if (!silent) state.push("note_table_break", "", 0).content = match[0];
    state.pos = lineBreak.lastIndex;
    return true;
  });

  parser.block.ruler.before("fence", "note_math_block", (state, start, end, silent) => {
    const at = state.bMarks[start]! + state.tShift[start]!;
    const first = state.src.slice(at, state.eMarks[start]);
    if (!first.startsWith("$$")) return false;
    const sameLine = /^\$\$(.+)\$\$\s*$/.exec(first);
    if (!sameLine && first.trimEnd() !== "$$") return false;
    let last = start;
    if (!sameLine) {
      for (last = start + 1; last < end; last++) {
        if (state.sCount[last]! < state.blkIndent && !state.isEmpty(last)) break;
        const from = state.bMarks[last]! + state.tShift[last]!;
        if (state.src.slice(from, state.eMarks[last]).trimEnd() === "$$") break;
      }
      if (last >= end || state.src.slice(state.bMarks[last]! + state.tShift[last]!, state.eMarks[last]).trimEnd() !== "$$") return false;
    }
    if (silent) return true;
    const token = state.push("fence", "code", 0);
    token.info = "math";
    token.content = sameLine ? sameLine[1]! : state.getLines(start + 1, last, state.sCount[start]!, true);
    token.map = [start, last + 1];
    state.line = last + 1;
    return true;
  }, { alt: ["paragraph", "reference", "blockquote", "list"] });

  parser.inline.ruler.before("escape", "note_math", (state, silent) => {
    const start = state.pos;
    if (state.src[start] !== "$" || /[\s$]/.test(state.src[start + 1] ?? " ")) return false;
    const end = Math.min(state.posMax, start + 4002);
    for (let pos = start + 1; pos < end; pos++) {
      const char = state.src[pos];
      if (char === "\n") return false;
      if (char === "\\") { pos++; continue; }
      if (char !== "$") continue;
      if (/[\s$]/.test(state.src[pos - 1]!) || /[\d$]/.test(state.src[pos + 1] ?? "")) return false;
      if (!silent) state.push("text", "", 0).content = remember(state.env, { type: "math", latex: state.src.slice(start + 1, pos) });
      state.pos = pos + 1;
      return true;
    }
    return false;
  });

  parser.inline.ruler.before("link", "note_wiki", (state, silent) => {
    const start = state.pos;
    const image = state.src[start] === "!";
    if (!state.src.startsWith("[[", start + Number(image))) return false;
    const match = /^!?\[\[([^\]\n]{1,1000})\]\]/.exec(state.src.slice(start, Math.min(state.posMax, start + 1005)));
    if (!match) return false;
    const [target, ...alias] = match[1]!.split("|");
    if (!silent) state.push("text", "", 0).content = remember(state.env,
      { type: "wiki", target: match[0].slice(Number(image)), label: alias.join("|") || target!, image });
    state.pos += match[0].length;
    return true;
  });

  // CommonMark refuses a closing delimiter after punctuation when followed by
  // an ideograph. Likewise it refuses intraword underscores. CJK prose uses
  // those constructions without the whitespace required in Latin text.
  parser.inline.ruler.before("emphasis", "note_cjk_emphasis", (state, silent) => {
    const pos = state.pos;
    if (state.src[pos] !== "*" && state.src[pos] !== "_") return false;
    const match = /^(\*\*|\*|__|_)(?![\s*_])(.{1,4000}?)(?<!\s)\1(?![*_])/u.exec(state.src.slice(pos, Math.min(state.posMax, pos + 4005)));
    if (!match) return false;
    const after = state.src[pos + match[0].length] ?? "", before = state.src[pos - 1] ?? "";
    const ideograph = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const inner = match[2]!;
    if (!(ideograph.test(after) && /[\p{P}\p{S}]$/u.test(inner)) &&
        !(match[1]!.startsWith("_") && (ideograph.test(before) || ideograph.test(after)))) return false;
    if (/[*_\\`\[]/.test(inner)) return false;
    if (!silent) {
      const type = match[1]!.length === 2 ? "strong" : "em";
      state.push(type + "_open", type, 1);
      state.push("text", "", 0).content = inner;
      state.push(type + "_close", type, -1);
    }
    state.pos += match[0].length;
    return true;
  });

  parser.core.ruler.after("inline", "note_inline_tokens", state => {
    for (const [index, token] of state.tokens.entries()) {
      if (token.type !== "inline" || !token.children) continue;
      const parent = state.tokens[index - 1]?.type;
      const inCell = parent === "th_open" || parent === "td_open";
      let href: string | null = null;
      token.children = token.children.flatMap(child => {
        if (child.type === "note_table_break") {
          child.type = inCell ? "hardbreak" : "text";
        }
        if (child.type === "image" && child.children) {
          child.content = child.children.map(part => part.type === "softbreak" || part.type === "hardbreak" ? "\n" : part.content).join("");
          if (href) {
            // Reader images become blocks. Keep the enclosing link as text
            // under the same link mark before the Reader splits those blocks.
            const label = new state.Token("text", "", 0);
            label.content = child.content || href;
            return [child, label];
          }
        }
        if (child.type === "link_open") href = child.attrGet("href");
        if (child.type === "link_close") href = null;
        if (href && child.type === "code_inline") {
          child.type = "text";
          child.content = remember(state.env, { type: "code", text: child.content });
        }
        return [child];
      });
    }
  });
});

export function readNoteMarkdown(source: string) {
  const env: Environment = { marker: "\uE000" + randomUUID().replaceAll("-", "") + "\uE000", entries: [] };
  const result = read(source, value => value, env);
  return { ...result, entries: env.entries, marker: new RegExp(env.marker + "(\\d+)" + env.marker, "g") };
}
