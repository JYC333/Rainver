import { expect, it } from "vitest";
import { importMarkdownBody, exportMarkdownDocument, markdownFrontMatter } from "../src/modules/knowledge/noteMarkdownFormat.js";
import { visitNoteTags } from "../src/modules/knowledge/noteBodyIndex.js";
import { noteLinkTarget } from "../src/modules/access/noteLinkTarget.js";
import { validateBody } from "../src/modules/knowledge/noteBodyValidation.js";

const text = (value: string, ...marks: string[]) => ({
  type: "text", text: value, ...(marks.length && { marks: marks.map(type => ({ type })) }),
});
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const math = (latex: string) => ({ type: "inlineMath", attrs: { latex } });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const preserveLink = (href: string) => href;
const linkedText = (value: string, href: string) => ({ ...text(value), marks: [{ type: "link", attrs: { href } }] });

it("scans long uninterrupted text and file anchors with a bounded runtime", () => {
  const value = "中".repeat(400_000) + " 保存#真标签 paper.markdown#heading https://example.com/#part";
  const start = performance.now();
  expect([...visitNoteTags(doc(paragraph(text(value))))]).toEqual(["真标签"]);
  const elapsed = performance.now() - start;
  console.log(`400k-character tag scan: ${elapsed.toFixed(2)} ms`);
  expect(elapsed).toBeLessThan(350);
});

it("recognizes relative and configured-origin Note paths only", () => {
  const source = { space_id: "space", id: "source" }, origin = "https://rainver.example";
  for (const href of ["./target", "/my-notes/target", origin + "/knowledge/notes/target", "//rainver.example/spaces/space/notes/target"]) {
    expect(noteLinkTarget(href, source, origin)).toEqual({ space_id: "space", id: "target" });
  }
  for (const href of ["#target", "/wiki/notes/Music", "https://en.wikipedia.org/wiki/notes/Music", "//external.org/my-notes/target", "/notes/a%2Fb"]) {
    expect(noteLinkTarget(href, source, origin)).toBeNull();
  }
});

it("preserves an entire rich body on two consecutive conversions", () => {
  const heading = { type: "heading", attrs: { level: 2 }, content: [text("同名标题")] };
  const imageKeys = { spaceId: "space", noteId: "note", fileId: "1e121637-4fc6-4d4b-9360-193558727064" };
  const attachment = { type: "noteAttachment", attrs: { ...imageKeys, name: "a.pdf", size: 12 } };
  const link = "https://example.com/original";
  const media = (href: string, alt: string, image: boolean) => image ? { type: "image", attrs: { ...imageKeys, alt } } :
    href.endsWith("/a.pdf") || href === "a.pdf" ? attachment : null;
  const source = importMarkdownBody(
    `[合同终稿，注意第 3 条](a.pdf)\n\n[![图](a.png)](${link})\n\n| A | B |\n| --- | --- |\n| 一<br>二 | 三<BR/>四 \`<br>\` &lt;br&gt; |\n\n正文<br>保留`,
    preserveLink, media);
  const imported = [
    paragraph(text("合同终稿，注意第 3 条")), attachment,
    { type: "image", attrs: { ...imageKeys, alt: "图" } }, paragraph(linkedText("图", link)),
    { type: "table", content: [
      { type: "tableRow", content: ["A", "B"].map(value => ({ type: "tableHeader", content: [paragraph(text(value))] })) },
      { type: "tableRow", content: [
        { type: "tableCell", content: [paragraph(text("一"), { type: "hardBreak" }, text("二"))] },
        { type: "tableCell", content: [paragraph(text("三"), { type: "hardBreak" }, text("四 "), text("<br>", "code"), text(" <br>"))] },
      ] },
    ] },
    paragraph(text("正文<br>保留")),
  ];
  expect(source).toEqual(doc(...imported));
  const body = doc(
    ...imported,
    paragraph(text("重点：", "bold"), text("内容"), text("斜体", "italic"), text("后文。")),
    paragraph(text("# 只是正文")), paragraph(text("- 不是列表")), paragraph(text("1. 不编号")), paragraph(text("---")),
    paragraph(text("It costs $5 and $10, and "), math("\\{a\\}*c*d"), text(".")),
    { type: "blockMath", attrs: { latex: "\\begin{matrix}\na & b \\\\\nc & d\n\n- 1\n+ 4\n\\end{matrix}" } },
    { type: "table", content: [
      { type: "tableRow", content: [
        { type: "tableHeader", content: [paragraph(text("A"))] },
        { type: "tableHeader", content: [paragraph(text("B"))] },
      ] },
      { type: "tableRow", content: [
        { type: "tableCell", content: [paragraph(text("a|b", "code"))] },
        { type: "tableCell", content: [paragraph(math("|x|"))] },
      ] },
    ] },
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [
      paragraph(text("第一行 | "), text("c|d", "code"), { type: "hardBreak" }, math("|y|")), paragraph(text("第二段")),
    ] }] }] },
    { type: "noteCallout", attrs: { tone: "warning" }, content: [paragraph(text("注意：这段不能多出空格"))] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true, dueOn: "2026-12-26" }, content: [
      paragraph(text("Parent")), { type: "taskList", content: [
        { type: "taskItem", attrs: { checked: false, dueOn: "2027-01-01" }, content: [paragraph(text("Child"))] },
      ] },
    ] }] },
    { type: "details", content: [{ type: "detailsSummary", content: [text("汇总_ [一]")] },
      { type: "detailsContent", content: [paragraph(text("展开内容"))] }] },
    heading, structuredClone(heading),
    paragraph({ type: "text", text: "code", marks: [{ type: "link", attrs: { href: "https://example.com/blog/notes/hello" } }, { type: "code" }] }),
    { type: "image", attrs: { ...imageKeys, alt: "像素_ [一]" } },
  );
  const warning = new Set<string>();
  const exportBody = (value: Record<string, unknown>) => exportMarkdownDocument({ title: "C# 100% ? 笔记" }, value,
    { warnings: warning, link: preserveLink, media: (_attrs, image) => image ? "attachments/a%231%25%3F%20file.png" : "attachments/a.pdf" });
  const original = exportBody(body);
  const first = importMarkdownBody(markdownFrontMatter(original).body, preserveLink, media);
  expect(first).toEqual(body);
  validateBody(first);
  const secondFile = exportBody(first);
  expect(importMarkdownBody(markdownFrontMatter(secondFile).body, preserveLink, media)).toEqual(body);
  expect(secondFile).toBe(original);
  expect(warning.size).toBe(0);
});

it("keeps footnote definitions and references as literal text on round trips", () => {
  const source = "正文引用[^1]和[^2]\n\n[^1]: 说明\n[^2]:整段中文说明 **原文**\n\n[普通链接][ref]\n\n[ref]: https://example.com";
  const read = (markdown: string) => importMarkdownBody(markdown, preserveLink, () => null);
  const first = read(source);
  expect(first).toEqual(doc(
    paragraph(text("正文引用[^1]和[^2]")),
    paragraph(text("[^1]: 说明")),
    paragraph(text("[^2]:整段中文说明 **原文**")),
    paragraph(linkedText("普通链接", "https://example.com")),
  ));
  const exported = exportMarkdownDocument({}, first, { warnings: new Set(), link: preserveLink, media: () => null });
  expect(read(markdownFrontMatter(exported).body)).toEqual(first);
});

it("imports Obsidian and Notion conventions without swallowing body or equation text", () => {
  const obsidian = [
    "---", "title: 2024", "tags: [Science, 'Machine Learning', 123]", "---", "",
    "中文_斜体_后文与**重点：**内容", "", "[[Research|别名]]", "", "![[a#1.png]]", "",
    "$$", "\\begin{matrix}", "a & b \\\\", "", "- 1", "+ 2", "\\end{matrix}", "$$", "",
    "It costs $5 and $10 and $\\{a\\}*c*d$.",
  ].join("\n");
  const { metadata, body } = markdownFrontMatter(obsidian);
  expect(metadata.title).toBe(2024);
  expect(importMarkdownBody(body, href => href === "[[Research|别名]]" ? "/notes/research" : null,
    (href, label) => href === "[[a#1.png]]" ? { type: "image", attrs: { alt: label } } : null)).toEqual(doc(
    paragraph(text("中文"), text("斜体", "italic"), text("后文与"), text("重点：", "bold"), text("内容")),
    paragraph({ type: "text", text: "别名", marks: [{ type: "link", attrs: { href: "/notes/research" } }] }),
    { type: "image", attrs: { alt: "a#1.png" } },
    { type: "blockMath", attrs: { latex: "\\begin{matrix}\na & b \\\\\n\n- 1\n+ 2\n\\end{matrix}" } },
    paragraph(text("It costs $5 and $10 and "), math("\\{a\\}*c*d"), text(".")),
  ));
  const notion = "---\n\nFirst paragraph\n\n---\n\n# Notion Page\n\n[Linked note](Other%20page%201234.md)\n\n![Screenshot](Notion%20Page/screenshot.png)";
  const front = markdownFrontMatter(notion);
  expect(front.body).toBe(notion);
  const imported = importMarkdownBody(front.body, preserveLink, () => null);
  expect(imported).toEqual(doc({ type: "horizontalRule" }, paragraph(text("First paragraph")), { type: "horizontalRule" },
    { type: "heading", attrs: { level: 1 }, content: [text("Notion Page")] },
    paragraph({ type: "text", text: "Linked note", marks: [{ type: "link", attrs: { href: "Other%20page%201234.md" } }] }),
    paragraph({ type: "text", text: "Screenshot", marks: [{ type: "link", attrs: { href: "Notion%20Page/screenshot.png" } }] })));
});

it("reports embedded image fallback and safely degrades a legacy empty table", () => {
  const warnings = new Set<string>();
  const result = importMarkdownBody("![embedded](data:image/png;base64,aA==)", preserveLink, () => null, 0, warnings);
  expect(result).toEqual(doc(paragraph(text("embedded"))));
  expect([...warnings]).toContain("Embedded or unsupported image; kept image label");
  expect(exportMarkdownDocument({ title: "legacy" }, doc({ type: "table", content: [] }),
    { warnings, link: preserveLink, media: () => null })).toContain("title: legacy");
  expect([...warnings]).toContain("empty table");
});
