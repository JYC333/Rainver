import { parseWorkDocTitle } from "./method/betterNotesMethod.js";
import type { WorkDocRow } from "./documents.js";
import type { WorkDocSet } from "./sets.js";

/**
 * The document a person means by a number, a name or an id. A number is that
 * of the main documents unless a directory is named; a name is looked for
 * there first, then in every directory. What fits several is never guessed:
 * the candidates are given back, so nothing is written over by a number alone.
 * An id says nothing against a directory named with it: one that lies elsewhere
 * is refused (`document_elsewhere`), and is no name for a new document either.
 *
 * The closer name comes first, wherever each document lies: its whole title,
 * then that without the number, then a part of it that names it too (the short
 * word, the description), and only then what is a little like it. Among equally
 * close ones it is the main documents' first, then an earlier version, which is
 * refused, then any other directory's. So neither one's part stands in the way
 * of the other's whole title.
 *
 * A number or a name means a present document. An earlier one that gave its
 * place away (`places.ts`) is reached by its id alone, also while the present
 * one is in the trash: what fits only an earlier one is said to
 * (`document_superseded`), and is neither that one nor whatever else is a
 * little like it, here or in another directory, nor a new document.
 */
export type DocumentProblem = "document_not_found" | "document_ambiguous" | "document_superseded" | "document_elsewhere";
export type Resolved<D> = { doc: D } | { problem: DocumentProblem; candidates: D[] };

/** Documents as a refusal names them. */
export const candidatesOf = (docs: readonly WorkDocRow[]) => docs.map(doc => ({ document_id: doc.note_id, title: doc.title, ...(doc.superseded && doc.status === "active" ? { earlier_version: true } : {}) }));

const plain = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s「」《》“”"'：:，,。.\-_/]+/gu, "");

export function resolveDirectory<S extends Pick<WorkDocSet, "id" | "name">>(sets: readonly S[], ref: string): { set: S } | { problem: "directory_not_found" } {
  const asked = plain(ref);
  const set = sets.find(item => item.id !== null && item.id === ref.trim()) ?? sets.find(item => item.id === null ? ["主目录", "主文档", "main"].includes(asked) : plain(item.name ?? "") === asked);
  return set ? { set } : { problem: "directory_not_found" };
}

export function resolveDocument<D extends Pick<WorkDocRow, "note_id" | "title" | "slot_code" | "status" | "collection_id"> & Partial<Pick<WorkDocRow, "superseded">>>(docs: readonly D[], ref: string, directory?: string | null): Resolved<D> {
  const asked = ref.trim(), byId = docs.find(doc => doc.note_id === asked);
  if (byId) return directory === undefined || byId.collection_id === directory ? { doc: byId } : { problem: "document_elsewhere", candidates: [byId] };
  const reach = directory === undefined ? docs : docs.filter(doc => doc.collection_id === directory);
  const earlier = (doc: D) => Boolean(doc.superseded) && doc.status === "active", present = reach.filter(doc => !earlier(doc));
  const samePlace = (a: D, b: D) => a.slot_code === b.slot_code && a.collection_id === b.collection_id;
  const one = (found: readonly D[]): Resolved<D> | null => {
    const active = found.filter(doc => doc.status === "active"), pick = active.length ? active : found;
    return pick.length === 1 ? { doc: pick[0]! } : pick.length ? { problem: "document_ambiguous", candidates: pick.slice(0, 10) } : null;
  };
  /** The present ones of their places first, then the earlier ones themselves. */
  const gaveWay = (found: readonly D[]): Resolved<D> | null => found.length ? { problem: "document_superseded", candidates: [...present.filter(doc => doc.status === "active" && found.some(old => samePlace(old, doc))), ...found].slice(0, 10) } : null;
  const main = (doc: D) => doc.collection_id === (directory ?? null), olds = reach.filter(earlier);
  const number = /^第?\s*(\d{2,3})\s*(?:号|篇|号文档|\.)?$/u.exec(asked.normalize("NFKC"));
  if (number) { const has = (doc: D) => main(doc) && doc.slot_code === number[1]; return one(present.filter(has)) ?? gaveWay(olds.filter(has)) ?? { problem: "document_not_found", candidates: [] }; }
  const wanted = plain(asked);
  if (!wanted) return { problem: "document_not_found", candidates: [] };
  /** How closely it is called that: 0 its whole title, 1 without the number, 2 a part that names it too; null not at all. */
  const closeness = (doc: D): number | null => {
    if (plain(doc.title) === wanted) return 0;
    const title = parseWorkDocTitle(doc.title);
    if (!title.ok) return null;
    const word = `${title.shortWord}${title.version ? `V${title.version}` : ""}`, code = title.form === "parallel" ? title.date : title.slot;
    if (plain(`${word}${title.description}`) === wanted) return 1;
    return [word, `${code}${word}`, title.description].some(name => plain(name) === wanted) ? 2 : null;
  };
  const like = (doc: D) => wanted.length >= 2 && plain(doc.title).includes(wanted);
  for (const close of [0, 1, 2]) {
    const exact = present.filter(doc => closeness(doc) === close);
    // What an earlier one is called, and the present one of its place is not, is looked for nowhere else.
    const found = one(exact.filter(main)) ?? gaveWay(olds.filter(old => closeness(old) === close && !exact.some(doc => samePlace(old, doc)))) ?? one(exact.filter(doc => doc.status === "active"));
    if (found) return found;
  }
  return one(present.filter(doc => main(doc) && like(doc))) ?? gaveWay(olds.filter(old => main(old) && like(old)))
    ?? one(present.filter(doc => closeness(doc) !== null)) ?? one(present.filter(like)) ?? gaveWay(olds.filter(like)) ?? { problem: "document_not_found", candidates: [] };
}
