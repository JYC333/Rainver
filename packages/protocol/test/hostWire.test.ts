import { describe, expect, it } from "vitest";
import { HostDaemonFrameSchema, HostServerFrameSchema, HostFolderReadFrameSchema, HostInstallToolFrameSchema, HostManagedCliFrameSchema, HostUpdateOwnToolFrameSchema, RuntimeProbeSchema, HostLaunchProviderBindingSchema } from "../src/hostWire.js";
import { HostSkillFilesSchema, SkillImportPreviewRequestSchema, SkillImportRequestSchema } from "../src/skills.js";

it("accepts completion from older Hosts and retains an executing Host's optional timezone", () => {
  const frame = { type: "complete", run_id: "run-1", launch_id: "launch-1", exit_code: 0, timed_out: false, error: null };
  expect(HostDaemonFrameSchema.parse(frame)).toEqual(frame);
  expect(HostDaemonFrameSchema.parse({ ...frame, time_zone: "Asia/Tokyo" })).toMatchObject({ time_zone: "Asia/Tokyo" });
  expect(HostDaemonFrameSchema.safeParse({ ...frame, time_zone: "" }).success).toBe(false);
  expect(HostDaemonFrameSchema.safeParse({ ...frame, time_zone: "x".repeat(129) }).success).toBe(false);
});

it("preserves the launch fence and Host cleanup marker for Cursor EOF", () => {
  const close = { type: "stdin_close", run_id: "run-1", launch_id: "launch-1" };
  expect(HostServerFrameSchema.parse(close)).toEqual(close);
  const complete = { type: "complete", run_id: "run-1", launch_id: "launch-1",
    exit_code: 1, timed_out: false, error: null, eof_reaped: true };
  expect(HostDaemonFrameSchema.parse(complete)).toEqual(complete);
});

it("preserves the Host's bounded native login failure on completion", () => {
  const complete = { type: "complete", run_id: "run-1", launch_id: "launch-1",
    exit_code: 1, timed_out: false, error: null };
  for (const startup_failure of ["login_required", "login_refresh_unavailable"]) {
    expect(HostDaemonFrameSchema.parse({ ...complete, startup_failure })).toEqual({ ...complete, startup_failure });
  }
  expect(HostDaemonFrameSchema.safeParse({ ...complete, startup_failure: "vendor log" }).success).toBe(false);
});

it("discovers global Skills using opaque ids without accepting a caller filesystem path", () => {
  expect(HostServerFrameSchema.parse({ type: "skill_scan", request_id: "scan-1", path: "/private" })).toEqual({ type: "skill_scan", request_id: "scan-1" });
  expect(HostServerFrameSchema.safeParse({ type: "skill_read", request_id: "read-1", skill_id: "../secret" }).success).toBe(false);
  expect(HostServerFrameSchema.parse({ type: "skill_read", request_id: "read-1", skill_id: "a".repeat(64) })).toMatchObject({ skill_id: "a".repeat(64) });
  const source = { source_type: "local_workspace", host_id: "host-1", skill_id: "a".repeat(64) };
  expect(SkillImportPreviewRequestSchema.safeParse(source).success).toBe(true);
  expect(SkillImportRequestSchema.safeParse({ ...source, package_hash: "b".repeat(64) }).success).toBe(true);
  expect(SkillImportPreviewRequestSchema.safeParse({ ...source, path: "/private" }).success).toBe(false);
  expect(HostSkillFilesSchema.safeParse(Array.from({ length: 9 }, (_, index) => ({ path: `file-${index}`, content_base64: "A".repeat(349528) }))).success).toBe(false);
});

it("own CLI update accepts only fixed runtime recipes, never caller commands", () => {
  const frame = { type: "update_own_tool", request_id: "update-1", runtime_key: "codex_cli" };
  expect(HostUpdateOwnToolFrameSchema.parse({ ...frame, command: "arbitrary" })).not.toHaveProperty("command");
  expect(HostUpdateOwnToolFrameSchema.safeParse({ ...frame, runtime_key: "arbitrary" }).success).toBe(false);
});

it("carries directory pagination without dropping the path or offset", () => {
  const frame = { type: "folder_read", request_id: "read-1", workspace_location_id: "location-1", kind: "tree", protected: false, path: ".agent", tree_offset: 500 };
  expect(HostFolderReadFrameSchema.parse(frame)).toMatchObject({ path: ".agent", tree_offset: 500 });
  expect(HostFolderReadFrameSchema.safeParse({ ...frame, tree_offset: -1 }).success).toBe(false);
});

const probe = {
  runtime_key: "opencode",
  runtime: "opencode",
  argv: ["opencode", "acp"],
  distribution: null,
  version: null,
  login: null,
  remote_host_only: false,
};

describe("Host runtime probe identity", () => {
  it("preserves fixed login process settings and post-login verification commands", () => {
    const login = { command: ["claude", "/login"], env: { DISABLE_AUTOUPDATER: "1" },
      verification_command: ["claude", "--version"], managed_verification_command: ["{tree}/claude", "--version"] };
    const state = { env: { CLAUDE_CONFIG_DIR: ".claude" }, home_subdir: ".claude", credential_file: ".credentials.json", shared_credential_env: "CLAUDE_SECURESTORAGE_CONFIG_DIR" };
    const parsed = RuntimeProbeSchema.parse({ ...probe, login, state });
    expect(parsed.login).toEqual(login);
    expect(parsed.state).toEqual(state);
    expect(HostLaunchProviderBindingSchema.parse({
      profile_key: "agents/a/conversation/c/claude_code/ambient", env: {}, profile_env: state.env,
      files: [], credential_source: "host_login", login_link: state,
    }).login_link?.shared_credential_env).toBe("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    expect(RuntimeProbeSchema.safeParse({ ...probe, login: { ...login, verification_command: [] } }).success).toBe(false);
  });
  it("keeps path-bound logins distinct from file links and rejects unknown layouts", () => {
    const binding = {
      profile_key: "agents/a/conversation/c/acp_minimax_code/ambient", env: {}, files: [],
      profile_env: { MINIMAX_DATA_DIR: ".minimax", MAVIS_DATA_DIR: ".minimax" },
      credential_source: "host_login", login_link: { path_bound_login: "minimax-code-v1" },
    };
    expect(HostLaunchProviderBindingSchema.parse(binding)).toEqual(binding);
    for (const login_link of [{ path_bound_login: "../other" },
      { ...binding.login_link, home_subdir: ".", credential_file: "other" }]) {
      expect(HostLaunchProviderBindingSchema.safeParse({ ...binding, login_link }).success).toBe(false);
    }
  });

  it("names a runtime only by runtime_key", () => {
    expect(RuntimeProbeSchema.parse(probe)).toMatchObject({ runtime_key: "opencode" });
    expect(RuntimeProbeSchema.safeParse({ ...probe, runtime_key: "" }).success).toBe(false);
    const { runtime_key: _omitted, ...withoutKey } = probe;
    expect(RuntimeProbeSchema.safeParse(withoutKey).success).toBe(false);
  });

  it("drops a second identity field rather than carrying it as an alias", () => {
    const parsed = RuntimeProbeSchema.parse({ ...probe, adapter_type: "claude_code" });
    expect(parsed).not.toHaveProperty("adapter_type");
    expect(parsed.runtime_key).toBe("opencode");
  });
});

describe("install_tool transport", () => {
  const frame = {
    type: "install_tool",
    request_id: "install-1",
    runtime_key: "opencode",
    version: "1.18.31",
    distribution: { kind: "binary", platforms: {} },
    login: null,
  };

  it("carries an explicit built-in Host route and refuses unknown modes", () => {
    expect(HostInstallToolFrameSchema.parse({ ...frame, egress_transport: { mode: "system_tun" } }))
      .toMatchObject({ egress_transport: { mode: "system_tun" } });
    expect(HostInstallToolFrameSchema.safeParse({ ...frame, egress_transport: { mode: "unsafe_direct" } }).success)
      .toBe(false);
  });
});

it("keeps Sources execution separate from workspace and credential-bearing launches", () => {
  const execution = { execution_id:"source-1", version_sha256:"a".repeat(64), code:"export default()=>({})", input_json:"{}",
    limits:{wall_ms:1000,memory_bytes:134217728,cpu_quota_percent:50,processes:32,output_bytes:4096,requests:10} };
  expect(HostServerFrameSchema.parse({type:"source_execute",execution})).toEqual({type:"source_execute",execution});
  for (const extra of [{cwd:"/"},{env:{API_KEY:"secret"}},{credential_id:"other"},{isolation:{egress_profile:"default"}}]) {
    expect(HostServerFrameSchema.safeParse({type:"source_execute",execution:{...execution,...extra}}).success).toBe(false);
  }
});
it("bounds Sources kernel tasks and rejects credential-bearing request headers",async()=>{
  const {SourceRequestSchema,SourceExecutionLimitsSchema}=await import('../src/sourceExecution.js');
  expect(SourceRequestSchema.safeParse({sequence:1,url:'https://a.test',method:'GET',headers:{authorization:'secret'}}).success).toBe(false);
  expect(SourceRequestSchema.safeParse({sequence:1,url:'https://a.test',method:'GET',headers:{'if-none-match':'"v1"'}}).success).toBe(true);
  expect(SourceExecutionLimitsSchema.safeParse({wall_ms:1000,memory_bytes:134217728,cpu_quota_percent:50,processes:1,output_bytes:100,requests:1}).success).toBe(false);
});

it("carries only an exact managed vendor CLI version", () => {
  const frame = { type: "managed_cli", request_id: "install-1", runtime_key: "codex_cli", operation: { action: "update", version: "0.166.0" } };
  expect(HostManagedCliFrameSchema.parse(frame)).toMatchObject({ operation: { version: "0.166.0" } });
  expect(HostManagedCliFrameSchema.safeParse({ ...frame, operation: { action: "update", version: "latest" } }).success).toBe(false);
});

it('carries an exact adopting checkpoint for reclaim-6 cleanup and refuses incomplete versions',()=>{
 const checkpoint={workspace_id:'11111111-1111-4111-8111-111111111111',generation:2,commit:'a'.repeat(40),base_commit:'b'.repeat(40)};
 const frame={type:'execution_workspace_command',request_id:'cleanup',operation_id:'22222222-2222-4222-8222-222222222222',action:'cleanup',retain_branch:false,
  workspace:{kind:'location',workspace_location_id:'location',execution_workspace:{id:'33333333-3333-4333-8333-333333333333',generation:1,materialization_epoch:2}},reclaim_checkpoint:checkpoint};
 expect(HostServerFrameSchema.parse(frame)).toMatchObject({reclaim_checkpoint:checkpoint});
 expect(HostServerFrameSchema.safeParse({...frame,reclaim_checkpoint:{...checkpoint,generation:0}}).success).toBe(false);
 expect(HostServerFrameSchema.safeParse({...frame,reclaim_checkpoint:{...checkpoint,base_commit:undefined}}).success).toBe(false);
});
