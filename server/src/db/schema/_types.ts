import { getTableColumns } from "drizzle-orm";
import { customType, pgEnum, type AnyPgColumn, type PgTable } from "drizzle-orm/pg-core";

export const retrievalObjectType = pgEnum("retrieval_object_type", [
  "knowledge_item",
  "note",
  "source",
  "claim",
  "memory_entry",
  "project_public_summary",
  "source_item",
  "extracted_evidence",
  "inquiry_thread",
]);

// tsvector full-text search column (retrieval_chunks.tsv). Not a pgvector
// type — plain Postgres full-text search, which drizzle-orm/pg-core has no
// built-in helper for.
export const tsVector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

// retrieval_chunks.embedding is a deliberately unconstrained pgvector
// column (no fixed dimension — see the ck_retrieval_chunks_embedding_dimensions
// CHECK in migrations/0000_baseline.sql, which ties embedding_dimensions to
// vector_dims(embedding) per row). drizzle-orm's built-in vector() helper
// always emits a fixed `vector(N)`, so it can't represent this column
// without producing a spurious ALTER COLUMN TYPE diff.
export const pgVector = customType<{ data: number[] }>({
  dataType() {
    return "vector";
  },
});

// Columns of another table, read only when Drizzle resolves constraints. The
// table's SQL name is part of the type, so wiring the wrong table fails to
// compile (see coreSchemaTables.ts).
export type TableRef<Table extends string, Columns extends string> =
  () => Readonly<Record<Columns, AnyPgColumn<{ tableName: Table }>>>;

/** The SQL type of each column of a table, by its database name. */
export const columnSqlTypes = (table: PgTable): Map<string, string> =>
  new Map(Object.values(getTableColumns(table)).map((column) => [column.name, column.getSQLType()]));
