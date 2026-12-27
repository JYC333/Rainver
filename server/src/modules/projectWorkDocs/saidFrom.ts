/**
 * What words can tell of where they come from. Nothing here decides that two
 * texts mean the same: it finds what they visibly share, or what one says
 * that nobody had said before. A doubt always answers the protective way.
 */

const clean = (value: string) => value.normalize("NFKC").toLowerCase();
const all = (value: string, pattern: RegExp) => [...new Set([...value.matchAll(pattern)].map(match => match[0]))];
const flat = (value: string) => [...value.replace(/[\s\p{P}\p{S}]+/gu, "")];
const bigrams = (value: string): string[] => { const chars = flat(value); return chars.slice(1).map((char, i) => chars[i]! + char); };

export const sentencesOf = (text: string): string[] => text.split(/[。；;！!？?\n]+/u).map(item => item.trim()).filter(item => /[\p{L}\p{N}]/u.test(item));

/** Words that say nothing of their own about the matter: an entry may put them around somebody's words. */
const NEUTRAL = /决定|确定|选择|选用|采用|使用|改用|改为|确认|认为|表示|提出|要求|希望|计划|因此|所以|因为|由于|原因|理由|目前|当前|后续|接下来|下一步|用户|本人|团队|项目|方案|结论|不再|不|没有|需要|应该|可以|[的了是在和与及将已就都也把被为其这那对由从到并或者则但而且等后前中上下个于以向给让做用要会能再还有无]/gu;
const NUMBER = /\d+(?:[.,:/-]\d+)*%?/gu, LATIN = /[a-z][a-z0-9_.+/-]+/gu;

/**
 * Whether every sentence is one of these texts in much the same words: each number, Latin name and word of substance
 * in it stands in one text that said it. Anything it cannot find there leaves it unsaid, whatever it is about — this
 * decides that a sentence does not rest on something else that was read beside it, so a doubt answers no.
 */
export function saidIn(text: string, sources: readonly string[]): boolean {
  const sentences = sentencesOf(clean(text));
  if (!sentences.length) return false;
  const said = sources.map(source => { const words = clean(source); return { pairs: new Set(bigrams(words)), numbers: new Set(all(words, NUMBER)), names: new Set(all(words, LATIN)) }; });
  return sentences.every(sentence => said.some(source => {
    if (!all(sentence, NUMBER).every(token => source.numbers.has(token)) || !all(sentence, LATIN).every(name => source.names.has(name))) return false;
    const chars = flat(sentence);
    const kept = chars.map((char, i) => (i > 0 && source.pairs.has(chars[i - 1]! + char)) || (i + 1 < chars.length && source.pairs.has(char + chars[i + 1]!)));
    // What is not in the source, run by run, may only be neutral words.
    const rest = chars.map((char, i) => kept[i] ? "\n" : char).join("").split(/\n+/u);
    return kept.some(Boolean) && rest.every(run => run.replace(NEUTRAL, "") === "");
  }));
}

const DIGITS = new Map([..."零一二三四五六七八九"].map((char, i) => [char, i] as const)).set("〇", 0).set("两", 2);
const POWERS = new Map([["十", 10], ["百", 100], ["千", 1000]]);
const SCALE = new Map([["万", 1e4], ["w", 1e4], ["亿", 1e8], ["千", 1e3], ["k", 1e3], ["百", 100], ["m", 1e6], ["万亿", 1e12]]);

/** 十八万 as 180000; null for characters that only look like a number (十分、万一、千万别). */
function chineseNumber(value: string, unit: string | undefined): number | null {
  if (![...value].some(char => DIGITS.has(char)) && (value !== "十" || unit === "分")) return null;
  let total = 0, section = 0, digit = 0;
  for (const char of value) {
    if (DIGITS.has(char)) digit = POWERS.size && digit && !value.match(/[十百千万亿]/u) ? digit * 10 + DIGITS.get(char)! : DIGITS.get(char)!;
    else if (POWERS.has(char)) { section += (digit || 1) * POWERS.get(char)!; digit = 0; }
    else { total = (total + section + digit) * SCALE.get(char)!; section = 0; digit = 0; }
  }
  return total + section + digit;
}

/** Counts of these are how anybody numbers steps and parts of their own work. */
const STEPS: ReadonlySet<string> = new Set([..."个轮次步遍条篇组种类点项版部层级位份段节章"]);
const UNITS: ReadonlySet<string> = new Set([...STEPS, ..."元块美成倍折天日号周月年季期人台套件家分秒时小吨米"]);

/**
 * The amounts, dates and quantities a text states, each in one form however it is written (18 万, 十八万, 180,000).
 * A year, a version, a document's own number, and a small count of steps or parts are none: they turn up in any text.
 */
export function specifics(text: string): Set<string> {
  const found = new Set<string>();
  const said = clean(text)
    .replace(/(\d{4})[-/.年]\s*(\d{1,2})[-/.月]\s*(\d{1,2})(?!\d)/gu, " $2月$3日 ")
    .replace(/百分之\s*([\d.]+|[零〇一二两三四五六七八九十]+)/gu, " $1% ")
    // Names that hold a digit (bm25, v2, gpt-4), and documents by their number.
    .replace(/(?<![a-z0-9])[a-z][a-z0-9_.+/-]*/gu, " ").replace(/(?<!\d)\d{2}(?:\s*[、,]\s*\d{2})*(?=\s*(?:号文档|这?篇|文档|里|中(?!旬)))/gu, " ");
  for (const [, money, digits, scale, unit] of said.matchAll(/([$¥€£])?\s*(\d[\d,]*(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+)\s*(万亿|亿|万|千|百|w|k|m)?\s*(%|[\p{Script=Han}$€£¥])?/gu)) {
    const arabic = /\d/u.test(digits!), base = arabic ? Number(digits!.replace(/,/gu, "")) : chineseNumber(digits!, unit);
    if (base === null || !Number.isFinite(base)) continue;
    // A Chinese numeral alone may be part of any word.
    if (!arabic && unit !== "%" && !UNITS.has(unit ?? "") && !(digits!.length > 1 && /[十百千万亿]/u.test(digits!))) continue;
    const value = unit === "成" ? base * 10 : base * (scale ? SCALE.get(scale)! : 1);
    if (unit === "%" || unit === "成") { found.add(`${value}%`); continue; }
    if (!money && !scale && value >= 1900 && value <= 2100 && Number.isInteger(value) && (unit === "年" || !UNITS.has(unit ?? "") || !arabic)) continue;
    if (unit === "月" || unit === "日" || unit === "号") { found.add(`${value}${unit === "号" ? "日" : unit}`); continue; }
    if (value > 10 || money) found.add(String(value));
    else if (unit && UNITS.has(unit) && !STEPS.has(unit)) found.add(`${value}${unit}`);
  }
  return found;
}

/** Words any project's texts are full of: sharing them says nothing of where a sentence comes from. */
const COMMON_WORDS = /项目|文档|方案|计划|进度|会议|纪要|结论|记录|内容|资料|信息|数据|系统|平台|功能|接口|模块|版本|代码|测试|验收|标准|流程|需求|目标|任务|问题|设计|开发|上线|发布|评测|评审|整理|更新|讨论|沟通|安排|时间|团队|用户|工作|我们|你们|他们|这个|那个|哪些|已经|可以|需要|应该|如果|但是|因为|所以|以及|或者|进行|完成|开始|继续|目前|现在|今天|明天|本周|下周|下一步|确认|决定/gu;
const COMMON_NAMES: ReadonlySet<string> = new Set(("api sdk http https json xml yaml html css js ts sql app web ui ux id url uri llm ai ml pdf doc docs ppt excel word csv ok todo demo test tests beta alpha mvp prd kpi okr faq readme git github "
  + "the and for with this that from have has had will would can could should may must not are was were been its our your their they them then than there here what when which who how why all any one two new use used using into about after before over more most some such only also just need needs make made project document documents plan review").split(" "));

/** The distinctive runs of a text: Chinese characters singly and Latin words whole, broken wherever a common word stands. */
const runsOf = (text: string): string[][] => clean(text).replace(COMMON_WORDS, "\n").split(/[\n。；;！!？?，,、：:（）()「」“”"]+/u)
  .map(run => (run.match(/[a-z][a-z0-9_+#]*(?:[./-][a-z0-9_+#]+)*|\p{Script=Han}/gu) ?? []));
const windows = (runs: readonly string[][], size: number) => new Set(runs.flatMap(run => run.slice(size - 1).map((_, i) => run.slice(i, i + size).join(" "))));
/** Latin words that name something: not a common one, nor ordinary prose of a text written in it. */
function namesOf(text: string): Set<string> {
  const prose = (text.match(/\p{Script=Latin}+/gu) ?? []).length > 6 && !/\p{Script=Han}{4}/u.test(text);
  return new Set((text.normalize("NFKC").match(/(?<![\p{L}\p{N}_])[a-z][a-z0-9_+#]*(?:[./-][a-z0-9_+#]+)*/giu) ?? [])
    .filter(word => word.length > 1 && !COMMON_NAMES.has(word.toLowerCase()) && (!prose || /\d|[A-Z].*[A-Z]|[_/]|^[A-Z]/u.test(word))).map(word => word.toLowerCase()));
}

/** Whether a short name repeats an amount, date or name of a text: the only sharing a title is not bound to have with what it titles. */
export const namesParticular = (text: string, other: string): boolean => [specifics, namesOf].some(of => { const theirs = of(other); return [...of(text)].some(token => theirs.has(token)); });

const RUN = 4;
/**
 * Whether a text takes up something particular of another: an amount or date, a name, four words in a row that are not
 * everybody's, or most of one of its sentences. `known`: texts that cannot have come from it; what they already said is
 * nothing particular of it.
 */
export function takesUp(text: string, other: string, known: readonly string[] = []): boolean {
  const shares = (of: (value: string) => Iterable<string>) => {
    const theirs = new Set(of(other));
    for (const item of known) for (const token of of(item)) theirs.delete(token);
    return [...of(text)].some(token => theirs.has(token));
  };
  if (shares(specifics) || shares(namesOf) || shares(value => windows(runsOf(value), RUN))) return true;
  const plain = (value: string) => flat(clean(value)).join("");
  // A passage too short to have a run of its own is looked for whole.
  if (plain(other).length > 1 && plain(other).length < RUN + 1 && plain(text).includes(plain(other))) return !known.some(item => plain(item).includes(plain(other)));
  const said = sentencesOf(text).map(sentence => new Set(bigrams(clean(sentence))));
  return sentencesOf(other).some(sentence => {
    const theirs = [...new Set(bigrams(clean(sentence)))].filter(pair => !known.some(item => plain(item).includes(pair)));
    return theirs.length >= 5 && said.some(pairs => theirs.filter(pair => pairs.has(pair)).length >= Math.min(theirs.length, Math.max(5, pairs.size)) * 0.6);
  });
}

/** Whether a name says something of a text that nothing in `known` says already. A name is too short to share a run or a sentence, so it is also looked for whole. */
export function tellsOf(name: string, other: string, known: readonly string[]): boolean {
  if (takesUp(name, other, known)) return true;
  const plain = (value: string) => flat(clean(value)).join(""), whole = plain(name);
  return [...whole].length > 1 && plain(other).includes(whole) && !known.some(item => plain(item).includes(whole));
}

/** Words that pass on what a mail, or a party outside the conversation, said. */
const RELAYS = /(?:信|邮件)(?:里|中|上)|(?:来|回|发)信(?!息|号|任)|[那这该]封|(?:邮件|信)(?:说|写|提到|要求|通知)|(?:对方|客户|供应商|甲方|乙方|合作方|投资人|律师|[他她]们?|[a-z][a-z0-9_-]+)[^，。]{0,10}?(?:说|表示|同意|接受|答应|拒绝|报价|只肯|只给|愿意|打算|要求|提出)|\b(?:e-?mail|they|client|vendor|customer)\b.{0,20}\b(?:said|says|wrote|agreed|accept\w*|offer\w*|reject\w*|want\w*)\b/iu;

/**
 * Whether a sentence typed after a confidential mail was read can be told apart from it. The mail's own text is not kept
 * to compare with, so a sentence that passes something on, states an amount, date or quantity nobody had stated before
 * the mail was there, or takes up what was answered from the mail, cannot; an ordinary one can.
 */
export function apartFromMail(sentence: string, mail: { before: readonly string[]; replies: readonly string[] }): boolean {
  if (RELAYS.test(clean(sentence))) return false;
  const known = new Set(mail.before.flatMap(text => [...specifics(text)]));
  return [...specifics(sentence)].every(item => known.has(item)) && !mail.replies.some(reply => takesUp(sentence, reply, mail.before));
}
