import type { GraphProjection, GraphProjectionNode } from "@rainver/protocol";

import { escapeBacklinkRegex } from "./noteBlockBacklinks.js";

export const NOTE_RELATION_LIMIT = 60;

export function noteRelationProjection(
  root: GraphProjectionNode,
  relations: { node: GraphProjectionNode; incoming: boolean; kind: string }[],
): GraphProjection {
  const nodes = new Map([[root.id, root]]);
  const edges = new Map<string, GraphProjection["edges"][number]>();
  for (const { node, incoming, kind } of relations) {
    if (node.id === root.id) continue;
    const source = incoming ? node.id : root.id;
    const target = incoming ? root.id : node.id;
    const id = JSON.stringify([source, target, kind]);
    nodes.set(node.id, node);
    edges.set(id, { id, source, target, kind });
  }
  const incomingEdges: GraphProjection["edges"] = [];
  const outgoingEdges: GraphProjection["edges"] = [];
  for (const edge of edges.values()) {
    (edge.target === root.id ? incomingEdges : outgoingEdges).push(edge);
  }
  // Keep both directions represented in the compact preview, even on heavily cited Notes.
  const visibleEdges: GraphProjection["edges"] = [];
  for (let i = 0; visibleEdges.length < NOTE_RELATION_LIMIT && i < Math.max(incomingEdges.length, outgoingEdges.length); i++) {
    const incoming = incomingEdges[i];
    const outgoing = outgoingEdges[i];
    if (incoming) visibleEdges.push(incoming);
    if (outgoing && visibleEdges.length < NOTE_RELATION_LIMIT) visibleEdges.push(outgoing);
  }
  const visibleIds = new Set([root.id, ...visibleEdges.flatMap(edge => [edge.source, edge.target])]);
  return {
    nodes: [...nodes.values()].filter(node => visibleIds.has(node.id)).map(node => node.id === root.id
      ? { ...node, size: 40, metadata: { ...node.metadata, forceLabel: true } }
      : node),
    edges: visibleEdges,
    view: {
      mode: "local", rootId: root.id, depth: 1, limit: NOTE_RELATION_LIMIT + 1,
      generatedAt: new Date().toISOString(), truncated: edges.size > NOTE_RELATION_LIMIT,
    },
    layout: { mode: "concentric" },
  };
}

const citationSegment = (value: string) => escapeBacklinkRegex(encodeURIComponent(value));

// These are the canonical copied forms. Both the SQL backlink scan and the
// graph match the same raw path and query prefix.
export const inquiryCitationPattern = (project: string, thread: string) =>
  `projects/${citationSegment(project)}/inquiry\\?thread=${citationSegment(thread)}([&#].*)?`;
export const roomCitationPattern = (project: string, room: string, conversation: string) =>
  `projects/${citationSegment(project)}/rooms\\?room=${citationSegment(room)}&conversation=${citationSegment(conversation)}([&#].*)?`;

export const matchesCitationPath = (path: string, pattern: string) => new RegExp(`^/${pattern}$`).test(path);

interface Citation {
  kind: "note" | "knowledge_item" | "inquiry_thread" | "conversation" | "source_item" | "artifact" | "task";
  id: string;
  path: string;
  rawPath: string;
  url: URL;
  project?: string;
}

function citationFromUrl(path: string, rawPath: string, url: URL): Citation | null {
  const projectPage = /^\/projects\/[^/]+\/(inquiry|rooms)$/.exec(path);
  if (projectPage) {
    const inquiry = projectPage[1] === "inquiry";
    const id = url.searchParams.get(inquiry ? "thread" : "conversation");
    return id && id.length <= 36 ? { path, rawPath, url, id, kind: inquiry ? "inquiry_thread" : "conversation" } : null;
  }
  const match = /^\/(knowledge\/(?:notes|wiki)|projects\/[^/]+\/notes|library\/items|artifacts|(?:projects\/([^/]+)\/)?tasks)\/([^/]+)$/.exec(path);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[3]!);
  } catch {
    return null;
  }
  if (!id || id.length > 36) return null;
  const route = match[1]!;
  const kind = route.endsWith("/notes") ? "note" : route === "knowledge/wiki" ? "knowledge_item"
    : route === "library/items" ? "source_item" : route === "artifacts" ? "artifact" : "task";
  if (kind === "source_item" && (url.hash || (url.search && !/^\?projectId=[^?&#/]+$/.test(url.search)))) return null;
  return { path, rawPath, url, id, kind, project: match[2] };
}

/** Traverse stored link marks throughout the document. Labels come from authorized targets. */
export function noteCitationPaths(doc: unknown, spaceId: string, frontendOrigin?: string): Citation[] {
  const prefix = `/spaces/${encodeURIComponent(spaceId)}/`;
  const origin = frontendOrigin ? URL.parse(frontendOrigin)?.origin : null;
  const paths = new Map<string, Citation>();
  function visit(node: unknown) {
    if (!node || typeof node !== "object") return;
    const { marks, content } = node as { marks?: unknown[]; content?: unknown[] };
    if (Array.isArray(marks)) {
      for (const mark of marks) {
        if (!mark || typeof mark !== "object") continue;
        const { type, attrs } = mark as { type?: unknown; attrs?: { href?: unknown } };
        if (type !== "link" || typeof attrs?.href !== "string") continue;
        const href = attrs.href;
        if (!href.startsWith(prefix) && !(origin && href.startsWith(origin + prefix))) continue;
        const url = URL.parse(href, origin ?? "https://notes.invalid");
        if (!url || url.origin !== (origin ?? "https://notes.invalid") || !url.pathname.startsWith(prefix)) continue;
        const path = url.pathname.slice(prefix.length - 1);
        // The backlink scan sees the stored href, before URL normalization.
        const rawPath = href.slice(prefix.length - 1 + (href.startsWith(prefix) ? 0 : origin!.length));
        const citation = citationFromUrl(path, rawPath, url);
        if (citation) paths.set(rawPath, citation);
      }
    }
    if (Array.isArray(content)) content.forEach(visit);
  }
  visit(doc);
  return [...paths.values()];
}
