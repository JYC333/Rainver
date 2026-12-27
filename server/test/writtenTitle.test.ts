import { expect, it } from "vitest";
import { messageHasText } from "../src/modules/sources/libraryLinks/turn.js";

const wide = (text: string) => text.replace(/[!-~]/g, (each) => String.fromCharCode(each.charCodeAt(0) + 0xfee0));

it.each([
  ["Save it and call it Tide pools.", "Tide pools"],
  ["save it as TIDE\u3000POOLS, please", "Tide pools"],
  ["把它保存下来，标题叫潮池观察记录", "潮池观察记录"],
  ["标题就用潮池观察吧", "潮池观察"],
  // Between marks, or beside another script, its ends are to be seen.
  ["标题：潮池学。保存吧", "潮池学"],
  ["保存Tide pools这篇", "Tide pools"],
  ["ตั้งชื่อว่าสระน้ำขึ้นน้ำลงนะ", "สระน้ำขึ้นน้ำลง"],
  // Beside a link that ends at a mark of its script.
  ["保存https://example.org/a，标题叫潮池观察记录", "潮池观察记录"],
  ["https://example.org/a：潮池观察记录", "潮池观察记录"],
  ["看https://example.org/a？潮池观察记录", "潮池观察记录"],
  // A colon before digits that are no port.
  ["https://example.org/a：2026年潮池观察记录", "2026年潮池观察记录"],
  ["看https://example.org/a／《潮池》", "潮池"],
  ["看https://example.org/a？！标题叫潮池观察记录", "潮池观察记录"],
  ["看https://example.org/a｜潮池观察记录", "潮池观察记录"],
  ["（https://example.org/a）标题叫潮池观察记录", "潮池观察记录"],
  ["'https://example.org/a' is Tide pools", "Tide pools"],
  // What goes on after a space was no link.
  ["保存https://example.org/a，Tide pools", "Tide pools"],
  ["保存https://example.org/a：Tide pools这篇", "Tide pools"],
  // Quoted, so short is no chance.
  ["叫它《潮池》", "潮池"],
  ['Name it "AI"', "AI"],
])("takes %j as giving the title %j", (message, title) => expect(messageHasText(message, title)).toBe(true));

it.each([
  ["Save a paper for me", "a"],
  ["Is it on my list?", "is"],
  ["把这个保存到我的阅读里", "保存"],
  // A word and a piece of the next.
  ["把这个保存到我的阅读里", "存到我"],
  ["ตั้งชื่อว่าสระน้ำขึ้นน้ำลงนะ", "ชื่อว่า"],
  // Part of a word, or of the link.
  ["Save ｈｔｔｐｓ：／／ｅｘａｍｐｌｅ．ｏｒｇ／ｔｉｄｅ－ｐｏｏｌｓ", "tide-pools"],
  ["Save https://example.org／tide-pools", "tide-pools"],
  ["Save https://example.org/a？title=tide-pools", "tide-pools"],
  ["Save ｈｔｔｐｓ：／／ｅｘａｍｐｌｅ．ｏｒｇ：８０８０／ｔｉｄｅ－ｐｏｏｌｓ", "tide-pools"],
  ["Save https://example.org：8080/tide-pools", "tide-pools"],
  // Every character a link may have goes on after every mark that a sentence may have too, both as typed and in full width.
  ...[..."!#$%&'()*+,-./:;=?@[]_~aZ09"].flatMap((next) => [next, wide(next)]).flatMap((next) => [..."／？，；：！（）'"].map((mark) => [`Save https://example.org/a${mark}${next}x=tide-pools`, "tide-pools"])),
  ...[..."!#$%&'()*+,-./:;=?@[]_~"].flatMap((next) => [`Save https://example.org/a${wide(next)}tide-pools`, `Save ${wide(`https://example.org/a${next}tide-pools`)}`]).map((message) => [message, "tide-pools"]),
  ["Save https://example.org/a？;x=tide-pools", "tide-pools"],
  ["Save https://example.org/a／$tide-pools", "tide-pools"],
  ["看https://example.org／wiki／潮池观察记录", "潮池观察记录"],
  ["看https://example.org/wiki/潮池观察记录", "潮池观察记录"],
  ["看https://example.org/a？ｑ＝潮池观察记录", "潮池观察记录"],
  // Of what follows a mark, not a part.
  ["Save https://example.org/a，tide pools", "tide"],
  ["Save https://example.org/a？x=tide pools", "tide pools"],
  ["Save the concatenation paper", "cat"],
  ["Save the concatenation paper", "concaten"],
  ["Save https://example.org/tide-pools/paper", "tide-pools"],
  ["Save https://example.org/tide-pools/paper", "example.org"],
  ["Save it", "Tide pools"],
  ["Save it", " "],
])("does not take %j as giving the title %j", (message, title) => expect(messageHasText(message, title)).toBe(false));
