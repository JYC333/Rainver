import { inheritDatabaseReadAuthority } from "./readAuthority.js";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "./pool.js";
import { operationSqlCode, operationSavepoint, assertOperationSessionSql } from "./operationSql.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Queryable, QueryResult } from '../modules/routeUtils/common.js';
const operationWork = new AsyncLocalStorage<boolean>();
export function inOperationWork(): boolean {
  return operationWork.getStore() === true;
}
export function runOperationWork<T>(work: () => Promise<T>): Promise<T> {
  return operationWork.run(true, work);
}
/** Host-owned work started from inside operation work (never plugin code): its own pool access is not refused. */
export function runHostWorkOutsideOperation<T>(work: () => T): T {
  return operationWork.exit(work);
}
const ports = new WeakMap<object, {
  active: boolean;
  host: Queryable;
}>();
export function isOperationTransaction(db: Queryable): boolean {
  const state = ports.get(db);
  if (!state) return false;
  if (!state.active) throw new Error('Operation transaction expired');
  return true;
}
/** Runs one query and, when asked, reports duration without changing the query result or error. */
export async function observeOperationQuery<Row>(
  db: Queryable,
  sql: string,
  params: readonly unknown[] | undefined,
  onQuery?: (sql: string, durationMs: number) => void,
): Promise<QueryResult<Row>> {
  if (!onQuery) return db.query<Row>(sql, params);
  const started = performance.now();
  try {
    const result = await db.query<Row>(sql, params);
    try {
      onQuery(sql, performance.now() - started);
    } catch {
      // Diagnostic observation must not fail a successful query.
    }
    return result;
  } catch (error) {
    try {
      onQuery(sql, performance.now() - started);
    } catch {
      // Diagnostic observation must not replace the original SQL error.
    }
    throw error;
  }
}

type QueryObserver = (sql: string, durationMs: number) => void;

export function operationTransaction(
  db: Queryable,
  onQuery?: QueryObserver,
) {
  return createOperationPort(db, db, onQuery);
}

// pg retains named statements for the physical connection's lifetime.
// Bound both their count and text size. The name depends only on SQL.
const sendStatements = new WeakMap<PoolClient, Set<string>>();
const MAX_SEND_STATEMENTS = 96;

export function roomSendTransaction(client: PoolClient, onQuery?: QueryObserver) {
  const names = sendStatements.get(client) ?? new Set<string>();
  sendStatements.set(client, names);
  const db: Queryable = client;
  const queries: Queryable = {
    query<Row>(sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>> {
      if (params?.length && sql.length >= 256 && sql.length <= 16_384
        && /^\s*(?:select|with|insert|update)\b/i.test(sql)) {
        const name = "room_send_" + createHash("sha256").update(sql).digest("base64url");
        if (names.size < MAX_SEND_STATEMENTS || names.has(name)) {
          names.add(name);
          return client.query<Row & Record<string, unknown>>({ name, text: sql, values: [...params] });
        }
      }
      return db.query<Row>(sql, params);
    },
  };
  return createOperationPort(client, queries, onQuery);
}

/** Host owns lifecycle. Only checked SQL reaches the driver. Commit guards
 * and transaction-local timeouts stay on the original client. */
function createOperationPort(
  db: Queryable,
  queries: Queryable,
  onQuery?: QueryObserver,
): {
  db: Queryable;
  close(): void;
} {
  const state = {
    active: true,
    host: db
  };
  // Domain labels are translated into private host-owned savepoints. They cannot
  // target operation_work / approval savepoints or release the outer transaction.
  const savepoints: {label: string; name: string}[] = [];
  const prefix = `domain_${randomUUID().replaceAll('-', '')}_`;
  let nextSavepoint = 0;
  const runObserved = <Row>(sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>> =>
    observeOperationQuery<Row>(queries, sql, params, onQuery);
  const port: Queryable = {
    async query<Row>(sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>> {
      if (!state.active) throw new Error('Operation transaction expired');
      const code = operationSqlCode(sql);
      if (code.includes(';')) throw new Error('Operation transaction control refused');
      assertOperationSessionSql(code);
      const savepoint = operationSavepoint(code);
      if (savepoint) {
        if (params?.length) throw new Error('Savepoint parameters refused');
        const label = savepoint[2]!.toLowerCase();
        const action = savepoint[1]!.toUpperCase();
        if (action === 'SAVEPOINT') {
          const name = `${prefix}${nextSavepoint++}`;
          const result = await runObserved<Row>(`SAVEPOINT ${name}`);
          savepoints.push({label, name});
          return result;
        }
        let index = savepoints.length - 1;
        while (index >= 0 && savepoints[index]!.label !== label) index--;
        if (index < 0) throw new Error('Operation savepoint is not owned by this port');
        const point = savepoints[index]!;
        const release = action.startsWith('RELEASE');
        const result = await runObserved<Row>(`${release ? 'RELEASE' : 'ROLLBACK TO'} SAVEPOINT ${point.name}`);
        savepoints.splice(release ? index : index + 1);
        return result;
      }
      if (/^(begin|commit|rollback|abort|savepoint|release|start\s+transaction|set\s+(?:local\s+|session\s+)?transaction|prepare\s+transaction|end)\b/i.test(code)) throw new Error('Operation transaction control refused');
      return runObserved<Row>(sql, params);
    }
  };
  inheritDatabaseReadAuthority(db, port);
  ports.set(port, state);
  return {
    db: port,
    close() {
      state.active = false;
    }
  };
}

/** Internal host bridge only; never exported through plugin/protocol contexts. */
export function operationTransactionHost(db: Queryable): Queryable {
  const state = ports.get(db);
  if (!state?.active) throw new Error('Active host transaction required');
  return state.host;
}
