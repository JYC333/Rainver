import { pmBlockText } from "../knowledge/noteDocument.js";

/**
 * Whether a passage a person wrote may be reworded: the new text must keep what
 * the old one commits to. It is a check of what is there, not of how good the
 * new wording is, and it leans to keeping the original: a refusal costs only a
 * paragraph beside it.
 */

type Block = Record<string, unknown>;

/** Blocks that are words alone. Anything else (a picture, a file, a table, a reference, a formula) is never rewritten from text. */
const PLAIN: ReadonlySet<string> = new Set(["paragraph", "bulletList", "orderedList", "listItem", "text", "hardBreak", "noteTaskLink"]);
export function plainWords(block: Block): boolean {
  return PLAIN.has(String(block.type)) && (Array.isArray(block.content) ? (block.content as Block[]).every(plainWords) : true);
}

/** Words that allow, bind, decide, limit or doubt: with another one, or one more or less, a clause says something else. Each family counts as one, so a synonym is no change. */
const FAMILIES: ReadonlyArray<readonly [string, RegExp]> = [
  ["否定", /不(?!同|断|仅|过|少|久|错|妨)|没有|未(?!来)|无法|无需|禁止|避免|停止|取消|并非|除外|例外|别(?!的|人)|\b(?:not|never|no|without|cannot|can't|don't|won't|isn't)\b/iu],
  ["条件", /如果|若|除非|前提|只有|一旦|假如|当.{1,12}时|\b(?:if|unless|when|provided|only if)\b/iu],
  ["限定", /仅|只(?!是|要|好)|至少|至多|最多|不超过|以内|以上|以下|暂(?!停)|目前|限于|\b(?:only|at least|at most|up to|temporar\w*|for now)\b/iu],
  ["不确定", /可能|也许|大概|大约|约(?=\s*\d)|似乎|估计|推测|预计|倾向|待定|未定|待确认|不确定|存疑|或许|\b(?:may|might|perhaps|probably|likely|about|roughly|unclear|uncertain|tentative\w*|tbd)\b|[?？]/iu],
  ["义务", /必须|务必|应当|应该|不得|需要|不能|\b(?:must|shall|should|required?)\b/iu],
  ["许可", /允许|准许|许可|授权|可以|可(?=[由用供被在])|\b(?:can|allow\w*|permit\w*)\b/iu],
  ["否决", /否决|放弃|拒绝|改用|不采用|排除|\b(?:reject\w*|drop(?:ped)?|instead of)\b/iu],
  ["决定", /决定|确定|选定|定为|同意|\b(?:decid\w+|agreed|chosen|chose)\b/iu],
];

const clean = (value: string) => value.normalize("NFKC").toLowerCase();
const all = (value: string, pattern: RegExp) => [...new Set([...value.matchAll(pattern)].map(match => match[0]))];

function hrefs(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) { for (const child of node) hrefs(child, found); return found; }
  if (!node || typeof node !== "object") return found;
  const block = node as Block;
  for (const mark of Array.isArray(block.marks) ? block.marks as Block[] : []) {
    const href = mark.type === "link" ? (mark.attrs as { href?: unknown } | undefined)?.href : undefined;
    if (typeof href === "string") found.push(href);
  }
  hrefs(block.content, found);
  return found;
}

const NUMBER = /\d+(?:[.,:/-]\d+)*%?/gu;

/** One clause as it is compared: numbers and Latin words whole, every other character by itself, and the deciding words it holds. A question's mark belongs to its last clause. */
interface Clause { text: string; tokens: string[]; numbers: string[]; stance: string }

const TOKEN = /\d+(?:[.,:/-]\d+)*%?|[a-z][a-z0-9_+#]*(?:[./-][a-z0-9_+#]+)*|[^\s\p{P}\p{S}]/gu;
/** Words whose absence changes nothing of what a clause says. A direction, a part or a side (前后、内外、被、由、或) is none of them. */
const FILLER: ReadonlySet<string> = new Set([..."的了是在就其这那", "the", "a", "an", "is", "are", "was", "be", "it"]);

const clauseOf = (text: string): Clause => ({ text, tokens: text.match(TOKEN) ?? [], numbers: all(text, NUMBER), stance: FAMILIES.filter(([, words]) => words.test(text)).map(([family]) => family).join(" ") });
/** The words of blocks, one line for each of theirs: a hard break ends a line here, which a Note's plain text does not tell. */
function linesOf(blocks: readonly Block[]): string {
  const broken = (node: Block): Block => node.type === "hardBreak" ? { type: "text", text: "\n" } : Array.isArray(node.content) ? { ...node, content: (node.content as Block[]).map(broken) } : node;
  return clean(blocks.map(block => pmBlockText(broken(block))).join("\n"));
}

/** A line's end, with the marker of a list item that begins the next one. */
const BREAK = String.raw`\n(?:(?:-|\d{1,9}\.) )*`;
/**
 * “来源：”, “来源（评审会）：”, “Source 2:”, wherever it stands: a label by its colon, also right before a number and however
 * lines break it: what it names in brackets, its colon and what it gives may each begin a line. An English one is part of
 * a phrase behind a word on its own line (“The data source: 3 tables”), and of nothing on the line before.
 */
const SOURCE_LABEL = new RegExp(String.raw`(?:(?<![\p{L}\p{N}])来源|(?<![\p{L}\p{N}] ?)sources?)((?:[ \d"'*_)\]】」”]|${BREAK}|[([【「“][^()[\]【】「」“”:∶]{0,30}[)\]】」”]){0,12})([:∶])(?=(\d)?)(${BREAK})?`, "gu");
const joined = (part = "") => part.replace(new RegExp(BREAK, "gu"), found => found.replace(/[\n.-]/gu, " "));
/** Every source as one line of its own, its label set apart from what it gives. A colon between two digits (“来源 10:30 评审”) may be the number's own and stays in it. */
const sourcesApart = (text: string) => text.replace(/\s+/gu, space => /[\n\r\u2028\u2029]/u.test(space) ? "\n" : " ").replace(SOURCE_LABEL, (label: string, between: string, colon: string, digit?: string, after?: string) =>
  `\n${label.startsWith("来源") ? "来源" : "source"}：${joined(between)}${digit && /\d$/u.test(between) ? colon : "："}${joined(after)}`);
/** Sentences, each by its clauses in order; what is given as a source is one by itself. A comma or colon inside a number separates nothing. */
const sentencesOf = (text: string): Clause[][] => sourcesApart(text).split(/[。；;！!\n]+|(?<=[?？])|(?<=[a-z\d)"”][.])\s+/u).map(sentence => sentence.split(/[，：]|[,:](?!\d)/u).map(item => item.trim()).filter(item => /[\p{L}\p{N}]/u.test(item)).map(clauseOf)).filter(clauses => clauses.length);

/** What of `was` is not in `now` in the same order. */
function missingInOrder(was: readonly string[], now: readonly string[]): string[] {
  const best = Array.from({ length: was.length + 1 }, () => new Array<number>(now.length + 1).fill(0));
  for (let i = was.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--) best[i]![j] = was[i] === now[j] ? best[i + 1]![j + 1]! + 1 : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  const missing: string[] = [];
  let i = 0, j = 0;
  while (i < was.length) {
    if (j < now.length && was[i] === now[j]) { i++; j++; } else if (j < now.length && best[i]![j + 1]! >= best[i + 1]![j]!) j++; else missing.push(was[i++]!);
  }
  return missing;
}

/**
 * Whether `now` still says this clause and nothing beside: who and what in the same order, its numbers, and exactly its
 * permissions, duties, refusals, conditions, limits and doubts. A word more counts as much as a word less: “甲和乙” for
 * “甲” allows somebody nobody had allowed, and a further condition or thing changes what was decided.
 */
const keeps = (was: Clause, now: Clause) => was.stance === now.stance && [[was.tokens, now.tokens], [now.tokens, was.tokens]].every(([from, to]) => missingInOrder(from!, to!).every(token => FILLER.has(token)));

/** Words that carry what was said before them on to something more: “以及乙”, “also Bob”. */
const CONTINUES = /^(?:以及|和|与|及|或|也|还|并|包括|含|连同|外加|另外|此外|同样|(?:and|or|plus|also|including|as well)\b)/u;

/**
 * Whether one new sentence still says this one: its clauses one right after the other, so a condition or an exception
 * stays with what it is of. A plain statement may share its sentence with others as plain that do not carry it on;
 * `alone`: nothing stands beside it.
 */
const stillSaid = (sentence: readonly Clause[], now: readonly Clause[][], alone: boolean) => now.some(clauses => clauses.some((_, start) => {
  if (!sentence.every((clause, i) => clauses[start + i] !== undefined && keeps(clause, clauses[start + i]!))) return false;
  const beside = clauses.filter((_, i) => i < start || i >= start + sentence.length);
  return !beside.length || (!alone && [...sentence, ...beside].every(clause => !clause.stance) && beside.every(clause => !CONTINUES.test(clause.text)));
}));

/**
 * Words by which a sentence takes its meaning from the ones around it: what comes before or after what, a step, and
 * whatever points at something said elsewhere. A step is one because its place among the others may be the point of it.
 */
const TIED = new RegExp([
  "先|再(?!次)|然后|随后|之后|以后|后续|接着|接下来|继而|最后|最终|首先|其次|第[一二三四五六七八九十\\d]+步|此前|之前|以前|事前|事后|前提|届时|到时|同时|随即|立即|完成后|通过后|[前后](?=[，,])|才(?!能力)|就(?=[可能会])",
  "这|那(?!曲)|该|此|上述|前述|以上|以下|如下|前者|后者|其(?!他|它|余|实)|它|他们|她们|同上|照此|据此|因此|因而|所以|于是|否则|不然|但|不过|然而|只是|仍|也|还(?!款|原)|则",
  "审核|审批|批准|复核|核对|验收|签署|签字|会签|盖章|提交|发布|发送|通知|上线|部署|合并|回滚|付款|交付|归档|开始|结束|启动|停用|删除|备份|测试通过|起草|初稿|终稿|定稿",
  "\\b(?:then|after\\w*|before\\w*|next|finally|first(?:ly)?|second(?:ly)?|third(?:ly)?|last(?:ly)?|later|once|until|till|since|meanwhile|while|step|prior|following|subsequent\\w*|previous\\w*|start\\w*|begin\\w*|end|ends|finish\\w*)\\b",
  "\\b(?:this|that|these|those|it|its|they|them|their|he|she|such|above|below|former|latter|otherwise|therefore|thus|hence|so|however|but|yet|still|also|same|likewise)\\b",
  "\\b(?:draft\\w*|approv\\w*|review\\w*|sign\\w*|countersign\\w*|submit\\w*|publish\\w*|release\\w*|deploy\\w*|merge\\w*|send\\w*|notif\\w*|verif\\w*|roll\\w* back|pay|pays|paid|deliver\\w*|archive\\w*|delete\\w*|back\\w* up)\\b",
].join("|"), "iu");
const ordered = (block: Block): boolean => block.type === "orderedList" || (Array.isArray(block.content) && (block.content as Block[]).some(ordered));

/** How often these sentences say this one, clause after clause. */
const timesSaid = (sentence: readonly Clause[], among: readonly Clause[][]) =>
  among.reduce((sum, clauses) => sum + clauses.filter((_, start) => sentence.every((clause, i) => clauses[start + i] !== undefined && keeps(clause, clauses[start + i]!))).length, 0);

/** A sentence given as a source: set apart like that it no longer says what it names. */
const asSource = (sentence: readonly Clause[]) => /^[\s\p{P}]*(?:来源|sources?)$/u.test(sentence[0]?.text ?? "");

/** Words that are struck out: there to be read, and said no longer. */
function struck(node: unknown): string {
  if (Array.isArray(node)) return node.map(struck).join("");
  const block = (node ?? {}) as Block;
  if (typeof block.text !== "string") return struck(block.content ?? []);
  return Array.isArray(block.marks) && (block.marks as Block[]).some(mark => mark.type === "strike") ? block.text : "";
}

/** A label in front of a plain passage, by its colon: words the first sentence itself says, and no step or stance of their own. */
function labels(now: string, first: readonly Clause[]): boolean {
  const label = /^\s*([^：:，,。；;！!?？\n]{1,24})[：:](?!\d)/u.exec(now)?.[1];
  if (label === undefined || TIED.test(label)) return false;
  const { tokens, stance } = clauseOf(label);
  return tokens.length > 0 && !stance && first.some(clause => ` ${clause.tokens.join(" ")} `.includes(` ${tokens.join(" ")} `));
}

/**
 * What rewording `before` as `after` would lose; empty when nothing the check
 * can see is lost. Links, code and quoted names must survive as they are, and
 * every sentence must still be there as one: each of its clauses with the same
 * matter in the same order, nothing put into it, and the same permission, duty,
 * refusal, condition, limit or doubt, and as many times as before. A meaning turned round out of the same words is thereby a
 * loss, and so is any wording that cannot be told to say the same.
 *
 * `after` is the new text alone, without the source line the server puts under
 * it: that is the caller's to add, and nothing here is taken for one by its
 * words. A sentence the new text itself gives as a source is one more thing
 * said, that no passage had: it neither makes up for what is gone nor passes.
 *
 * Sentences may change places only where none of them decides anything, is a
 * step, or points at another: “after that, publish” means whatever stands
 * before it. A passage that holds any of these is only said again: the same
 * clauses, one for one, with nothing before, between or after them. Not even a
 * label is told apart from one more step there (“审批。” before “先审批。”), so
 * whatever is new goes in a paragraph of its own. A plain passage may take a
 * sentence that is a step, but only behind what it says.
 */
export function lostInRewording(before: readonly Block[], after: readonly Block[]): string[] {
  const lost: string[] = [];
  if (!before.every(plainWords)) return ["非文字内容"];
  if (struck(before) !== struck(after)) lost.push("删除线");
  const was = linesOf(before), now = linesOf(after), compact = now.replace(/\s+/gu, "");
  const links = new Set(hrefs(after));
  for (const href of new Set(hrefs(before))) if (!links.has(href)) lost.push(href);
  for (const quoted of all(was, /[「《“][^」》”]{1,40}[」》”]/gu)) if (!compact.includes(quoted.slice(1, -1).replace(/\s+/gu, ""))) lost.push(quoted);
  const sentences = sentencesOf(now), old = sentencesOf(was), wordsOf = (sentence: readonly Clause[]) => sentence.map(clause => clause.text).join("，");
  for (const sentence of sentences) if (asSource(sentence) && !old.some(item => wordsOf(item) === wordsOf(sentence))) lost.push(wordsOf(sentence));
  // Beside what allows, binds, limits or doubts, whatever is added could be read into it: such a passage is only said again, and what is new goes in a paragraph of its own.
  const deciding = old.some(sentence => sentence.some(clause => clause.stance));
  for (const sentence of old) if (!stillSaid(sentence, sentences, deciding)) lost.push(wordsOf(sentence));
  if (deciding) for (const sentence of sentences) if (!stillSaid(sentence, old, true)) lost.push(wordsOf(sentence));
  for (const sentence of old) if (timesSaid(sentence, old) !== timesSaid(sentence, sentences)) lost.push(wordsOf(sentence));
  // Clause by clause, however the sentences are cut.
  const tied = (among: readonly Clause[][]) => among.some(sentence => sentence.some(clause => TIED.test(clause.text)));
  const strict = deciding || before.some(ordered) || tied(old);
  if (strict || tied(sentences)) {
    const from = old.flat(), then = sentences.flat();
    if (!strict && from[0] && then[0] && !keeps(from[0], then[0]) && labels(now, old[0]!)) then.shift();
    from.forEach((clause, i) => { if (!then[i] || !keeps(clause, then[i]!)) lost.push(clause.text); });
    if (strict && then.length > from.length) lost.push(...then.slice(from.length).map(clause => clause.text));
  }
  return lost;
}
