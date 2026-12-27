import { pluginRoleNames, assertPluginRuntimeRole } from './roleReconcile.js';
export { pluginRoleNames, provisionPluginRoles } from './roleReconcile.js';
import { randomUUID } from 'node:crypto';
import type { PluginDb, OperationActor, Queryable } from '@rainver/protocol';
import { PluginInvocationSerial } from './invocationSerial.js';
import { assertPluginSql } from './operationSqlPolicy.js';
import { operationTransaction, operationTransactionHost, isOperationTransaction } from '../../db/operationTransaction.js';
import { poisonTransaction } from '../../db/tx.js';
interface ScopeSettings {
  role: string;
  path: string;
  plugin: string | null;
  space: string | null;
  person: string | null;
}
/** Every invocation reads its scope twice and writes it twice, so each is one statement and one round trip. */
const readScope = async (host: Queryable) => (await host.query<ScopeSettings>(
  `SELECT current_user AS role,current_setting('search_path') AS path,current_setting('rainver.plugin_id',true) AS plugin,
    current_setting('rainver.space_id',true) AS space,current_setting('rainver.user_id',true) AS person`)).rows[0]!;
const enterScope = (host: Queryable, scope: ScopeSettings) => host.query(
  `SELECT set_config('role',$1,true),set_config('search_path',$2,true),set_config('rainver.plugin_id',$3,true),
    set_config('rainver.space_id',$4,true),set_config('rainver.user_id',$5,true)`,
  [scope.role, scope.path, scope.plugin ?? '', scope.space ?? '', scope.person ?? '']);
/** As `SET LOCAL ROLE` and `SET LOCAL search_path`: until the transaction or its savepoint ends. */
const enterRole = (host: Queryable, role: string, path: string) =>
  host.query("SELECT set_config('role',$1,true),set_config('search_path',$2,true)", [role, path]);
const hostInvocations = new WeakMap<PluginDb, {
  host: Queryable;
  role: string;
  path: string;
  runtime: string;
  schema: string;
  serial: PluginInvocationSerial;
}>();
/** Narrow host adapters only: never expose this callback port to plugin code. */
export function pluginHostWrite<T>(db: PluginDb, fn: (host: Queryable) => Promise<T>): Promise<T> {
  const state = hostInvocations.get(db);
  if (!state) {
    const failure = Promise.reject<T>(new Error('Plugin host port expired'));
    void failure.catch(() => {});
    return failure;
  }
  return state.serial.run('host', async () => {
    const point = `host_${randomUUID().replaceAll('-', '')}`;
    await state.host.query(`SAVEPOINT ${point}`);
    const port = operationTransaction(state.host);
    try {
      await enterRole(state.host, state.role, state.path);
      const result = await fn(port.db);
      await enterRole(state.host, state.runtime, `${state.schema},pg_temp`);
      await state.host.query(`RELEASE SAVEPOINT ${point}`);
      return result;
    } catch (e) {
      await state.host.query(`ROLLBACK TO SAVEPOINT ${point}`);
      await state.host.query(`RELEASE SAVEPOINT ${point}`);
      throw e;
    } finally {
      port.close();
    }
  });
}
/** Joins the P1 transaction. Core audit/request writes always resume as the host role. */
export async function withPluginDb<T>(port: Queryable, id: string, actor: OperationActor, fn: (db: PluginDb) => Promise<T>): Promise<T> {
  let host = operationTransactionHost(port);
  // Proposal decisions can add another bounded port around the P1 port.
  // Only the trusted host changes roles; the plugin still receives a fresh bounded port.
  while (isOperationTransaction(host)) host = operationTransactionHost(host);
  const {
      schema,
      runtime
    } = pluginRoleNames(id);
  await assertPluginRuntimeRole(host, id);
  const savepoint = `plugin_${randomUUID().replaceAll('-', '')}`;
  const expected: ScopeSettings = { role: runtime, path: `${schema},pg_temp`, plugin: id, space: actor.space_id, person: actor.on_behalf_of_user_id! };
  const original = await readScope(host);
  if (!/^[a-z_][a-z0-9_]*$/.test(original.role)) throw new Error('Unsupported host role');
  await host.query(`SAVEPOINT ${savepoint}`);
  const bounded = operationTransaction(host);
  let active = true;
  const serial = new PluginInvocationSerial();
  const db: PluginDb = {
    query(sql, params) {
      return serial.run('plugin', async () => {
        if (!active) throw new Error('PluginDb expired');
        assertPluginSql(sql);
        return bounded.db.query(sql, params);
      });
    },
    transaction(scope, work) {
      return serial.run('plugin', async () => {
        if (!active) throw new Error('PluginDb expired');
        if (scope.spaceId !== actor.space_id || scope.userId !== actor.on_behalf_of_user_id) throw new Error('Plugin scope mismatch');
        const point = `nested_${randomUUID().replaceAll('-', '')}`;
        await bounded.db.query(`SAVEPOINT ${point}`);
        try {
          return await serial.scope(() => work(db));
        } catch (error) {
          await bounded.db.query(`ROLLBACK TO SAVEPOINT ${point}`);
          throw error;
        } finally {
          await bounded.db.query(`RELEASE SAVEPOINT ${point}`);
        }
      });
    }
  };
  try {
    await enterScope(host, expected);
    hostInvocations.set(db, {
      host,
      role: original.role,
      path: original.path,
      runtime,
      schema,
      serial
    });
    const output = await serial.scope(() => fn(db));
    const current = await readScope(host);
    if (current.plugin !== expected.plugin || current.space !== expected.space || current.person !== expected.person) {
      poisonTransaction(host);
      throw new Error('Plugin scope tripwire');
    }
    if (current.role !== runtime) {
      poisonTransaction(host);
      throw new Error('Plugin role tripwire');
    }
    await enterScope(host, original);
    await host.query(`RELEASE SAVEPOINT ${savepoint}`);
    return output;
  } catch (error) {
    await host.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {
      poisonTransaction(host);
    });
    await host.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {
      poisonTransaction(host);
    });
    throw error;
  } finally {
    hostInvocations.delete(db);
    active = false;
    bounded.close();
  }
}
