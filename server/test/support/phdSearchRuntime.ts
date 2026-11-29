import type {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {seedServerRuntimeProfile} from './domainSeeds.js';

/** Configure a synthetic native installation on this test database's Server Host. */
export async function seedPhdSearchRuntime(pool: Pool, space: string, agent: string) {
  const runtimeKey = 'opencode';
  const runtimeInstallation = 'managed:1.0.0';
  const {rows: [host]} = await pool.query<{id: string}>(
    `UPDATE hosts SET status='online',last_heartbeat_at=now(),capabilities_json=$1::jsonb
       WHERE kind='server' RETURNING id`,
    [{runtimes: [runtimeKey], versions: {}, installations: {[runtimeKey]: [{id: runtimeInstallation, version: '1.0.0', logged_in: true, options: null, health_check_protocol: 'acp'}]}}]);
  const hostId = host?.id ?? randomUUID();
  const profile = await seedServerRuntimeProfile(pool, {space, agent, hostId, runtimeKey, runtimeInstallation});
  await pool.query(`UPDATE agent_runtime_profiles
    SET execution_host_id=$2, workspace_mode='managed', workspace_location_id=NULL,
        runtime_key=$3, runtime_installation=$4, backend_mode='runtime_native', model_provider_id=NULL, enabled=true
    WHERE id=$1`, [profile, hostId, runtimeKey, runtimeInstallation]);
  return profile;
}
