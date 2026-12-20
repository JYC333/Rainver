// Explicit Linux acceptance against a real OpenCode 2.x binary; build first (protocol, agent-cli, host-daemon).
// Requires working bwrap; never skips. Usage: node test/opencodeNativeLogin.acceptance.mjs <path to the opencode binary>
//
// The script re-executes itself in a namespace with no network and an empty HOME, so it cannot reach a vendor and no
// CLI it starts resolves to a real login. Accounts, sessions, leases and the model endpoint are synthetic and live in a directory it deletes.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const self = fileURLToPath(import.meta.url);
const [binaryArgument, stage] = process.argv.slice(2);
assert.ok(binaryArgument && existsSync(binaryArgument), 'pass the path to an OpenCode 2.x binary');
const binary = resolve(binaryArgument);

if (stage !== 'inside') {
  const scratch = await mkdtemp(join(tmpdir(), 'rv-oc-'));
  try {
    const result = spawnSync('/usr/bin/bwrap', [
      '--die-with-parent', '--unshare-net', '--unshare-pid', '--clearenv', '--dev-bind', '/', '/', '--proc', '/proc',
      '--bind', scratch, scratch, '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', join(scratch, 'home'),
      '--setenv', 'TMPDIR', join(scratch, 'tmp'), '--setenv', 'SCRATCH', scratch,
      process.execPath, '--no-warnings', self, binary, 'inside',
    ], { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
} else {
  const root = process.env.SCRATCH;
  const KEYS = { first: 'SYNTHETIC-NOT-A-KEY-1', legacy: 'SYNTHETIC-NOT-A-KEY-2' };
  const LEASE = 'synthetic-lease-token';
  const XDG = { XDG_DATA_HOME: '.local/share', XDG_CONFIG_HOME: '.config', XDG_STATE_HOME: '.local/state', XDG_CACHE_HOME: '.cache' };
  const DATA = '.local/share/opencode';
  process.env.RAINVER_HOST_CONFIG_DIR = join(root, 'host');
  for (const directory of ['home', 'tmp', 'work', 'host']) await mkdir(join(root, directory), { recursive: true });

  const { saveConfig } = await import('../dist/config.js');
  const { handleLaunch, handleStdin, handleStdinClose } = await import('../dist/execution.js');
  const { askRuntimeOptions } = await import('../dist/api.js');
  const { managedToolHome, toolsDir } = await import('../dist/tools.js');

  const version = /\d+\.\d+\.\d+/.exec(execFileSync(binary, ['--version'], { encoding: 'utf8' }))[0];
  assert.ok(Number(version.split('.')[0]) >= 2, `this acceptance is for OpenCode 2.x, got ${version}`);
  const tree = join(toolsDir(), 'opencode', version);
  const loginHome = managedToolHome('opencode');
  const executable = join(tree, 'opencode');
  const installation = `managed:${version}`;
  await mkdir(tree, { recursive: true });
  await mkdir(join(loginHome, DATA), { recursive: true });
  await cp(binary, executable);
  await writeFile(join(tree, 'manifest.json'), JSON.stringify({ runtime_key: 'opencode', version, runtime_version: null, command: executable,
    args: ['acp'], env: {}, home: loginHome, login_command: null, login: null, installed_at: new Date().toISOString() }));
  const state = { env: XDG, home_subdir: DATA, credential_file: 'auth.json', accounts_format: 'json_object_by_provider', login_embedded_since: '2.0.0' };
  const vendor = (args, input) => execFileSync(executable, args, { input, encoding: 'utf8', cwd: join(root, 'work'), env: { PATH: '/usr/bin:/bin', HOME: loginHome } });

  // Synthetic model endpoint speaking Anthropic Messages, as the provider proxy does for a bound Run.
  const requests = [];
  const upstream = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; }).on('end', () => {
      const model = JSON.parse(body).model;
      requests.push({ url: request.url, key: request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, ''), model });
      const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'synthetic-ok' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
      event('message_stop', {});
      response.end();
    });
  });
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const modelsOf = (options) => (options ?? []).find((option) => option.id === 'model')?.options
    .flatMap((option) => option.options ?? [option]).map((option) => option.value) ?? [];
  const agent = (n) => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const container = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const profileOf = (n, backend) => join(root, 'host', 'agents', agent(n), 'profiles', 'conversation', container, 'opencode', backend);
  const transcript = [];
  let launches = 0;

  async function session({ n, backend = 'ambient', binding, isolation, model, prompt, copy = installation }) {
    const id = `run-${++launches}`;
    const waiting = new Map();
    let pending = '', text = '', next = 0, complete;
    const finished = new Promise((done) => { complete = done; });
    const send = (frame) => {
      transcript.push(JSON.stringify(frame));
      if (frame.type === 'complete') { complete(frame); for (const settle of waiting.values()) settle({ error: frame }); }
      if (frame.type !== 'output') return;
      pending += frame.chunk;
      for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        if (!line.startsWith('{')) continue;
        const message = JSON.parse(line);
        if (message.params?.update?.sessionUpdate === 'agent_message_chunk') text += message.params.update.content.text;
        if (message.id !== undefined && !message.method) waiting.get(message.id)?.(message);
      }
    };
    await handleLaunch({
      run_id: id, launch_id: id, workspace_location_id: 'folder', runtime_key: 'opencode', installation: copy, argv: ['opencode', 'acp'],
      keep_stdin_open: true, ...(isolation ? { isolation } : {}),
      provider_binding: { profile_key: `agents/${agent(n)}/conversation/${container}/opencode/${backend}`, env: {}, profile_env: XDG, files: [],
        credential_source: 'host_login', login_link: { home_subdir: DATA, credential_file: 'auth.json', login_embedded_since: '2.0.0' }, ...binding },
    }, send, (line) => transcript.push(line));
    const ask = (method, params) => new Promise((settle) => {
      const request = ++next;
      waiting.set(request, settle);
      handleStdin({ run_id: id, launch_id: id, value: `${JSON.stringify({ jsonrpc: '2.0', id: request, method, params })}\n` });
    });
    const initialized = await ask('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(initialized.result?.agentInfo?.version, version, JSON.stringify(initialized));
    const opened = await ask('session/new', { cwd: join(root, 'work'), mcpServers: [] });
    assert.ok(opened.result, JSON.stringify(opened));
    const selected = model ? await ask('session/set_config_option', { sessionId: opened.result.sessionId, configId: 'model', value: model }) : null;
    const answered = prompt ? await ask('session/prompt', { sessionId: opened.result.sessionId, prompt: [{ type: 'text', text: prompt }] }) : null;
    handleStdinClose({ run_id: id, launch_id: id });
    await finished;
    return { models: modelsOf(opened.result.configOptions), selected, answered, text };
  }

  const count = (home, table) => {
    const database = new DatabaseSync(join(home, DATA, 'opencode.db'));
    try { return database.prepare(`SELECT count(*) AS n FROM ${table}`).get().n; } finally { database.close(); }
  };
  async function holds(directory, needle) {
    for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
      if (entry.isFile() && (await readFile(join(entry.parentPath, entry.name))).includes(needle)) return true;
    return false;
  }
  const passed = (line) => console.log(`ok - ${line}`);

  const strictRead = { sandbox_mode: 'read_only', egress_profile: 'none' };
  const strictWrite = { sandbox_mode: 'read_write', egress_profile: 'none' };
  const configure = (trust) => saveConfig({ server_url: 'http://127.0.0.1:1', host_id: 'synthetic', token: 'synthetic', trust, workspaces: { folder: join(root, 'work') } });

  // One synthetic account in the installation, saved by the vendor's own command.
  const credential = [{ id: 'cred_synthetic', integrationID: 'minimax-cn-coding-plan', label: 'synthetic', active: true, value: { type: 'key', key: KEYS.first } }];
  vendor(['auth', 'import', '--standalone'], JSON.stringify(credential));
  const inInstallation = JSON.parse(vendor(['auth', 'list', '--standalone', '--format', 'json']));
  assert.deepEqual(inInstallation.map((entry) => entry.id), ['minimax-cn-coding-plan']);
  assert.ok(vendor(['models', '--standalone']).includes('minimax-cn-coding-plan/'), 'the CLI itself offers the account');
  assert.equal(existsSync(join(loginHome, DATA, 'auth.json')), false);
  passed(`OpenCode ${version} keeps the account in opencode.db and writes no auth.json`);
  const installationSessions = count(loginHome, 'session_v2');

  await configure('trusted');
  const probe = { runtime_key: 'opencode', runtime: 'opencode', argv: ['opencode', 'acp'], distribution: null, version: null, login: null, state, remote_host_only: false };
  const probed = await askRuntimeOptions([probe], (line) => transcript.push(line))(probe, installation);
  const offered = modelsOf(probed?.config_options);
  assert.ok(offered.length > 0, 'the probe answered');
  assert.equal(offered.some((model) => model.startsWith('minimax-cn-coding-plan/')), false);
  assert.equal(count(loginHome, 'session_v2'), installationSessions);
  passed('the capability probe offers no model an Agent session lacks, and writes no session to the installation');

  // The copy's own prices, read through `opencode serve` in a fresh empty state root.
  const free = probed?.native_free_models;
  assert.ok(Array.isArray(free) && free.length > 1, `the copy priced several models at zero: ${JSON.stringify(free)}`);
  assert.ok(free.every((model) => model.startsWith('opencode/') && offered.includes(model)), JSON.stringify({ free, offered }));
  assert.equal(count(loginHome, 'session_v2'), installationSessions);
  passed(`the probe reports ${free.length} models the copy itself prices at zero, all offered, none from the installation's account`);

  const native = await session({ n: 1, model: 'minimax-cn-coding-plan/MiniMax-M4' });
  assert.deepEqual(native.models.sort(), [...offered].sort());
  assert.ok(native.selected.error, 'an unavailable model is refused, not replaced');
  passed('a native launch offers exactly the probed models and refuses the missing one');

  // The machine's own copy: its login home is the HOME a native Run keeps, and the person's background service is up.
  await mkdir(join(root, 'bin'));
  await symlink(executable, join(root, 'bin', 'opencode'));
  process.env.PATH = `${join(root, 'bin')}:${process.env.PATH}`;
  const personal = (args, input) => execFileSync(executable, args, { input, encoding: 'utf8', cwd: join(root, 'work'), env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME } });
  personal(['auth', 'import', '--standalone'], JSON.stringify(credential));
  personal(['service', 'start']);
  assert.ok(personal(['models']).includes('minimax-cn-coding-plan/'), 'the running service offers the account');
  const personalSessions = count(process.env.HOME, 'session_v2');
  const ownOptions = await askRuntimeOptions([probe], (line) => transcript.push(line))(probe, 'own');
  const ownProbed = modelsOf(ownOptions?.config_options);
  assert.deepEqual([...(ownOptions?.native_free_models ?? [])].sort(), [...free].sort());
  const own = await session({ n: 8, copy: 'own' });
  assert.deepEqual(ownProbed.sort(), [...offered].sort());
  assert.deepEqual(own.models.sort(), [...offered].sort());
  assert.equal(count(process.env.HOME, 'session_v2'), personalSessions);
  assert.equal(count(profileOf(8, 'ambient'), 'credential'), 0);
  personal(['service', 'stop']);
  passed("the machine's own copy is equally separate while the person's background service runs");

  await configure('strict');
  for (const [n, isolation] of [[2, strictRead], [3, strictWrite]]) {
    const run = await session({ n, isolation });
    assert.deepEqual(run.models.sort(), [...offered].sort());
  }
  passed('read-only and read-write namespaces offer the same models');
  for (const n of [1, 2, 3]) {
    assert.equal(count(profileOf(n, 'ambient'), 'session_v2'), 1);
    assert.equal(count(profileOf(n, 'ambient'), 'credential'), 0);
  }
  assert.equal(count(loginHome, 'session_v2'), installationSessions);
  passed('each Agent holds its own single session and no credential');

  // Ask from inside the namespace: a stand-in 2.x copy that only tries to read the installation's store.
  const snoop = join(toolsDir(), 'opencode', '2.99.0');
  await mkdir(snoop, { recursive: true });
  await writeFile(join(snoop, 'opencode'), `#!/bin/sh\n[ "$1" = --version ] && { echo 2.99.0; exit 0; }\n`
    + `[ -r '${executable}' ] && echo namespace-sees-tree\n[ -e '${join(loginHome, DATA, 'opencode.db')}' ] && echo REACHED || echo unreachable\n`, { mode: 0o755 });
  await writeFile(join(snoop, 'manifest.json'), JSON.stringify({ ...JSON.parse(await readFile(join(tree, 'manifest.json'), 'utf8')),
    version: '2.99.0', command: join(snoop, 'opencode') }));
  for (const [index, isolation] of [strictRead, strictWrite].entries()) {
    const id = `reach-${index}`;
    const output = await new Promise((done) => {
      let text = '';
      void handleLaunch({ run_id: id, launch_id: id, workspace_location_id: 'folder', runtime_key: 'opencode', installation: 'managed:2.99.0',
        argv: ['opencode', 'acp'], isolation,
        provider_binding: { profile_key: `agents/${agent(4 + index * 2)}/conversation/${container}/opencode/ambient`, env: {}, profile_env: XDG, files: [],
          credential_source: 'host_login', login_link: { home_subdir: DATA, credential_file: 'auth.json', login_embedded_since: '2.0.0' } } },
      (frame) => { if (frame.type === 'output') text += frame.chunk; if (frame.type === 'complete') done(text); }, (line) => transcript.push(line));
    });
    assert.match(output, /unreachable/);
    assert.doesNotMatch(output, /REACHED/);
  }
  passed("the installation's store does not exist inside either namespace");

  // An installation upgraded from 1.x still has its old file; this version would import it into a new store.
  await writeFile(join(loginHome, DATA, 'auth.json'), JSON.stringify({ 'minimax-cn-coding-plan': { type: 'api', key: KEYS.legacy } }), { mode: 0o600 });
  const upgraded = await session({ n: 5, isolation: strictRead });
  assert.equal(upgraded.models.some((model) => model.startsWith('minimax-cn-coding-plan/')), false);
  assert.equal(count(profileOf(5, 'ambient'), 'credential'), 0);
  await rm(join(loginHome, DATA, 'auth.json'));
  passed('a leftover 1.x auth.json is not imported into an Agent profile');

  // The supported route to the same vendor: a ModelProvider lease, with the config the control plane writes.
  await configure('trusted');
  const bound = (token) => ({ credential_source: 'provider_lease', login_link: null, profile_env: { HOME: '.', ...XDG, OPENCODE_CONFIG: 'opencode.json' },
    files: [{ relative_path: 'opencode.json', contents: JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'rainver_provider/MiniMax-M4',
      provider: { rainver_provider: { npm: '@ai-sdk/anthropic', name: 'Synthetic MiniMax', options: { baseURL: `${upstreamUrl}/v1`, apiKey: token },
        models: { 'MiniMax-M4': { name: 'MiniMax-M4' } } } } }) }] });
  const leased = await session({ n: 1, backend: 'provider-1', binding: bound(LEASE), model: 'rainver_provider/MiniMax-M4', prompt: 'hi' });
  assert.ok(leased.models.includes('rainver_provider/MiniMax-M4'));
  assert.equal(leased.selected.error, undefined);
  assert.equal(leased.answered.result?.stopReason, 'end_turn', JSON.stringify(leased.answered));
  assert.match(leased.text, /synthetic-ok/);
  assert.ok(requests.length > 0 && requests.every((request) => request.key === LEASE && request.model === 'MiniMax-M4'), JSON.stringify(requests));
  passed('a ModelProvider-bound session lists, selects and answers with MiniMax-M4 through its lease only');

  // An official MiniMax connection: the control plane names OpenCode's built-in provider of that region
  // (`openCodeProviderId`), with the same lease URL and token, no package, and no other provider enabled.
  for (const providerId of ['minimax-cn', 'minimax']) {
    requests.length = 0;
    const builtIn = { credential_source: 'provider_lease', login_link: null, profile_env: { HOME: '.', ...XDG, OPENCODE_CONFIG: 'opencode.json' },
      files: [{ relative_path: 'opencode.json', contents: JSON.stringify({ $schema: 'https://opencode.ai/config.json', enabled_providers: [providerId],
        provider: { [providerId]: { name: 'Synthetic MiniMax', options: { baseURL: `${upstreamUrl}/v1`, apiKey: LEASE },
          models: { 'MiniMax-M4': { name: 'MiniMax-M4' } } } }, model: `${providerId}/MiniMax-M4` }) }] };
    const run = await session({ n: 1, backend: `provider-${providerId}`, binding: builtIn, model: `${providerId}/MiniMax-M4`, prompt: 'hi' });
    assert.ok(run.models.includes(`${providerId}/MiniMax-M4`), JSON.stringify(run.models));
    assert.ok(run.models.every((model) => model.startsWith(`${providerId}/`)), JSON.stringify(run.models));
    assert.equal(run.selected.error, undefined);
    assert.equal(run.answered.result?.stopReason, 'end_turn', JSON.stringify(run.answered));
    assert.match(run.text, /synthetic-ok/);
    assert.ok(requests.length > 0 && requests.every((request) => request.key === LEASE && request.model === 'MiniMax-M4' && request.url === '/v1/messages'),
      JSON.stringify(requests));
  }
  passed("an official MiniMax binding runs on OpenCode's built-in minimax-cn and minimax providers, offers only their models, and answers through its lease only");

  for (const key of Object.values(KEYS)) {
    assert.equal(transcript.some((line) => line.includes(key)), false, 'no key in a frame or log line');
    assert.equal(await holds(join(root, 'host', 'agents'), key), false, 'no key in any Agent profile');
  }
  passed('no synthetic key reached a frame, a log line or an Agent profile');
  upstream.close();
  process.exit(0);
}
