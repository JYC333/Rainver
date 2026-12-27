import pg from "pg";

type Status = "I" | "T" | "E" | null;
type Client = { query: (...args: unknown[]) => unknown; getTransactionStatus(): Status };

/**
 * Runs `work` and returns every savepoint statement sent on any connection of this process, with the transaction
 * status PostgreSQL had reported when it was sent. One sent with status other than `T` is the "SAVEPOINT can only
 * be used in transaction blocks" error in the server log, also when the sender swallowed it.
 */
export async function watchSavepoints<T>(work: () => Promise<T>): Promise<{ value: T; sent: string[]; outside: string[] }> {
  const target = pg.Client.prototype as unknown as Client, original = target.query;
  const sent: string[] = [], outside: string[] = [];
  target.query = function (this: Client, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    if (/^\s*(savepoint|release|rollback\s+to)\b/i.test(sql)) {
      sent.push(sql);
      if (this.getTransactionStatus() !== "T" && !/^\s*rollback/i.test(sql)) outside.push(sql);
    }
    return original.apply(this, args);
  };
  try { return { value: await work(), sent, outside }; } finally { target.query = original; }
}
