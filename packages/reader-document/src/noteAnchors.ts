// Note addresses include a second kind of anchor without changing the
// top-level block sequence used by capture and block operations.
export type NoteNode = Record<string, unknown>;

function record(value: unknown): NoteNode {
  return value && typeof value === "object" && !Array.isArray(value) ? value as NoteNode : {};
}

export function noteChildren(node: NoteNode): NoteNode[] {
  return Array.isArray(node.content) ? node.content.map(record) : [];
}

export function isNoteListItem(type: unknown): boolean {
  return type === "listItem" || type === "taskItem";
}

/** A converted to-do's paragraph begins with its task pointer. */
export function hasNoteTaskLink(item: NoteNode): boolean {
  return item.type === "taskItem" && noteChildren(noteChildren(item)[0] ?? {})[0]?.type === "noteTaskLink";
}

export function noteAnchorId(node: NoteNode): string | null {
  const id = record(node.attrs).blockId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function* noteAnchors(doc: unknown): Generator<NoteNode> {
  function* items(node: NoteNode): Generator<NoteNode> {
    for (const child of noteChildren(node)) {
      if (isNoteListItem(child.type)) yield child;
      yield* items(child);
    }
  }
  for (const block of noteChildren(record(doc))) {
    yield block;
    yield* items(block);
  }
}

/** Assign identical addresses on devices opening the same unnumbered list.
 * Paths are used only once. Existing IDs travel with their items afterward. */
export function withLegacyNoteItemIds<T extends NoteNode>(doc: T): T {
  const used = new Set([...noteAnchors(doc)].map(noteAnchorId).filter(Boolean));
  let ordinal = 0;
  function visit(node: NoteNode, prefix: string, path: string): NoteNode {
    let next = node;
    if (isNoteListItem(node.type) && !noteAnchorId(node)) {
      const candidate = `item-${prefix}-${path}`;
      ordinal += 1;
      const base = candidate.length <= 240 ? candidate : `item-deep-${ordinal}`;
      let id = base;
      for (let suffix = 1; used.has(id); suffix += 1) id = `${base}-${suffix}`;
      used.add(id);
      next = { ...node, attrs: { ...record(node.attrs), blockId: id } };
    }
    return mapChildren(next, (child, index) => visit(child, prefix, path ? `${path}.${index}` : String(index)));
  }
  return mapChildren(doc, (block, index) => {
    const id = noteAnchorId(block);
    return visit(block, id && id.length <= 140 ? id : `legacy-${index}`, "");
  }) as T;
}

function mapChildren(node: NoteNode, map: (child: NoteNode, index: number) => NoteNode): NoteNode {
  if (!Array.isArray(node.content)) return node;
  const content = node.content.map((child, index) => map(record(child), index));
  return content.some((child, index) => child !== (node.content as unknown[])[index])
    ? { ...node, content } : node;
}
