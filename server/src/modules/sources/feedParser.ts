import { XMLParser } from "fast-xml-parser";
import { excerpt } from "./contentParsing.js";
import { objectValue, isoOrNull } from "../routeUtils/values.js";
import { xmlArray, xmlText } from "./xmlValues.js";

export interface ParsedFeedItem {
  title: string;
  url: string | null;
  externalId: string | null;
  author: string | null;
  occurredAt: string | null;
  excerpt: string | null;
  metadata: Record<string, unknown>;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  textNodeName: "#text",
  cdataPropName: "#cdata",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

export function parseFeed(xml: string, connectorKey: "rss" | "atom" | string): ParsedFeedItem[] {
  const root = objectValue(parser.parse(xml));
  if (connectorKey === "atom" || root.feed) {
    return parseAtom(root.feed);
  }
  return parseRss(root.rss ?? root["rdf:RDF"] ?? root);
}

function parseRss(rootValue: unknown): ParsedFeedItem[] {
  const root = objectValue(rootValue);
  const channel = first(root.channel) ?? root;
  const items = xmlArray(objectValue(channel).item ?? root.item);
  return items.map((itemValue) => {
    const item = objectValue(itemValue);
    const title = xmlText(item.title) ?? xmlText(item.link) ?? xmlText(item.guid) ?? "Untitled feed item";
    const url = pdfEnclosureUrl(item.enclosure) ?? xmlText(item.link);
    const externalId = xmlText(item.guid) ?? url ?? title;
    const body = xmlText(item["content:encoded"]) ?? xmlText(item.description) ?? xmlText(item.summary);
    return {
      title,
      url,
      externalId,
      author: xmlText(item.author) ?? xmlText(item["dc:creator"]),
      occurredAt: isoOrNull(xmlText(item.pubDate) ?? xmlText(item.published) ?? xmlText(item["dc:date"])),
      excerpt: body ? excerpt(body) : null,
      metadata: {
        feed_type: "rss",
        categories: xmlArray(item.category).map(xmlText).filter((value): value is string => Boolean(value)),
      },
    };
  });
}

function parseAtom(rootValue: unknown): ParsedFeedItem[] {
  const feed = objectValue(rootValue);
  return xmlArray(feed.entry).map((entryValue) => {
    const entry = objectValue(entryValue);
    const url = atomLink(entry.link);
    const title = xmlText(entry.title) ?? url ?? xmlText(entry.id) ?? "Untitled feed item";
    const body = xmlText(entry.summary) ?? xmlText(entry.content);
    return {
      title,
      url,
      externalId: xmlText(entry.id) ?? url ?? title,
      author: atomAuthor(entry.author),
      occurredAt: isoOrNull(xmlText(entry.published) ?? xmlText(entry.updated)),
      excerpt: body ? excerpt(body) : null,
      metadata: {
        feed_type: "atom",
        updated_at: isoOrNull(xmlText(entry.updated)),
      },
    };
  });
}

function atomLink(value: unknown): string | null {
  const links = xmlArray(value);
  const pdfEnclosure = links.find((item) => {
    const row = objectValue(item);
    return xmlText(row["@rel"]) === "enclosure" && isPdfLink(xmlText(row["@href"]), xmlText(row["@type"]));
  });
  if (pdfEnclosure) return xmlText(objectValue(pdfEnclosure)["@href"]) ?? xmlText(pdfEnclosure);
  const preferred =
    links.find((item) => {
      const row = objectValue(item);
      const rel = xmlText(row["@rel"]);
      return !rel || rel === "alternate";
    }) ?? links[0];
  const row = objectValue(preferred);
  return xmlText(row["@href"]) ?? xmlText(preferred);
}

function pdfEnclosureUrl(value: unknown): string | null {
  for (const item of xmlArray(value)) {
    const row = objectValue(item);
    const url = xmlText(row["@url"]) ?? xmlText(row.url) ?? xmlText(item);
    if (isPdfLink(url, xmlText(row["@type"]) ?? xmlText(row.type))) return url;
  }
  return null;
}

function isPdfLink(url: string | null, mimeType: string | null): url is string {
  if (!url) return false;
  if (mimeType?.toLowerCase().split(";")[0]?.trim() === "application/pdf") return true;
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return url.split("?")[0]?.toLowerCase().endsWith(".pdf") ?? false;
  }
}

function atomAuthor(value: unknown): string | null {
  const author = first(value);
  const row = objectValue(author);
  return xmlText(row.name) ?? xmlText(author);
}

function first(value: unknown): unknown {
  return xmlArray(value)[0];
}
