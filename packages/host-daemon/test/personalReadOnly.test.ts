import { chmod, mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { saveConfig } from '../src/config.js';
import { handleLaunch, handleStdinClose, handleTerminate, planStrictLaunch } from '../src/execution.js';
import { assertReadOnlyBinds, workspacePathLeaseKeys, captureReadOnlyBasis, readOnlyRootGuard } from '../src/readOnlyWorkspace.js';
import { executableRoots, launchRoots } from '../src/readOnlyExecutables.js';
import type { HostDaemonFrame } from '@rainver/protocol';
vi.mock('node:child_process',async original=>{const actual=await original<typeof import('node:child_process')>();return {...actual,spawn:(command:string,...args:unknown[])=>actual.spawn(command==='/usr/bin/bwrap'?(process.env.RAINVER_HOST_BWRAP??command):command,...args as Parameters<typeof actual.spawn> extends [unknown,...infer R]?R:never)};});
let root = '';
afterEach(async () => {
  delete process.env.RAINVER_HOST_CONFIG_DIR;
  if (root) await rm(root, {
    recursive: true,
    force: true
  });
});
it('rejects writable shadows, symlink and hard-link aliases before launch', async () => {
  root = await mkdtemp(join(tmpdir(), 'personal-readonly-'));
  const workspace = join(root, 'workspace'),
    profile = join(root, 'profile');
  await mkdir(workspace);
  await mkdir(profile);
  await writeFile(join(workspace, 'file'), 'basis');
  await symlink(workspace, join(root, 'alias'));
  expect(workspacePathLeaseKeys(workspace, [])).toEqual(workspacePathLeaseKeys(join(root, 'alias'), []));
  expect(() => assertReadOnlyBinds([workspace], [{
    path: root,
    access: 'read_write'
  }])).toThrow(/overlaps/);
  await symlink(join(workspace, 'not-yet-created'), join(profile, 'dangling'));
  expect(() => assertReadOnlyBinds([workspace], [{
    path: profile,
    access: 'read_write'
  }])).toThrow(/symlink/);
  await rm(join(profile, 'dangling'));
  await link(join(workspace, 'file'), join(profile, 'hardlink'));
  expect(() => assertReadOnlyBinds([workspace], [{
    path: profile,
    access: 'read_write'
  }])).toThrow(/hard links/);
});
// Explicit OS acceptance: no silent skip. Set RAINVER_HOST_BWRAP to a test-only extracted binary if needed.
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('actual trusted Host launch overlaps two protected readers and makes alias writer await both exits', async () => {
  root = await mkdtemp(join(tmpdir(), 'personal-readonly-live-'));
  const repo = join(root, 'repo'),
    workspace = join(root, 'workspace');
  await mkdir(repo);
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
    },
    stdio: 'pipe'
  });
  git(['init']);
  await writeFile(join(repo, 'file'), 'basis');
  git(['add', 'file']);
  git(['commit', '-m', 'fixture']);
  git(['worktree', 'add', '-b', 'review', workspace]);
  expect(await captureReadOnlyBasis(workspace, join(repo, '.git'))).toBe(git(['rev-parse', 'HEAD^{tree}']).toString().trim());
  const originalObjects = git(['count-objects', '-v']).toString();
  const alias = join(root, 'alias');
  await symlink(workspace, alias);
  process.env.RAINVER_HOST_CONFIG_DIR = join(root, 'daemon');
  const server = createServer((_, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address() as {
    port: number;
  };
  await saveConfig({
    server_url: `http://127.0.0.1:${address.port}`,
    host_id: 'synthetic',
    token: 'synthetic',
    trust: 'trusted',
    workspaces: {
      primary: workspace,
      alias
    }
  });
  const messages: HostDaemonFrame[] = [];
  const waiters: Array<{
    test: (f: HostDaemonFrame) => boolean;
    resolve: (f: HostDaemonFrame) => void;
  }> = [];
  const send = (f: HostDaemonFrame) => {
    messages.push(f);
    for (const w of [...waiters]) if (w.test(f)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(f);
    }
  };
  const wait = async (test: (f: HostDaemonFrame) => boolean) => {
    const found = messages.find(test);
    if (found) return found;
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([new Promise<HostDaemonFrame>(resolve => waiters.push({
        test,
        resolve
      })), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(JSON.stringify(messages))), 8000);
      })]);
    } finally {
      clearTimeout(timer!);
    }
  };
  const script = `set -eu
for op in 'echo bad > file' 'touch created' 'rm file' 'mv file moved'; do if sh -c "$op" 2>/dev/null; then echo BAD_WRITE;exit 4;fi;done
index=$(git rev-parse --git-path index)
if sh -c 'echo bad > "$1"' sh "$index" 2>/dev/null; then echo BAD_INDEX;exit 5;fi
if git config --local readonly.escape true 2>/dev/null; then echo BAD_GIT;exit 6;fi
if sh -c 'echo bad > "$1"' sh "${alias}/file" 2>/dev/null;then echo BAD_ALIAS;exit 7;fi
if sh -c 'echo bad > "$1"' sh "/proc/${process.pid}/root${workspace}/file" 2>/dev/null;then exit 8;fi
/usr/bin/python3 - <<'PY_IPC'
import errno, socket
s,t = socket.socketpair(); s.close(); t.close()
for make in [lambda: socket.socket(socket.AF_UNIX), lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM), lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)]:
    try: make()
    except OSError as e: assert e.errno == errno.EPERM, e
    else: raise AssertionError("Unix client policy bypass")
s = socket.socket(socket.AF_INET); s.close()
print("IPC_POLICY_OK")
PY_IPC
echo report > "$RAINVER_OUTPUT_DIR/report.md"
echo cache > "$HOME/cache"
echo profilecache > "$CODEX_HOME/cache"
echo scratch > /tmp/scratch
printf 'READ_READY\\n'
read gate || true
`;
  try {
    const profileKey = 'agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/location/cccccccc-cccc-4ccc-8ccc-cccccccccccc/codex_cli/native';
    const binding = {
      profile_key: profileKey,
      env: {},
      profile_env: {
        CODEX_HOME: '.codex'
      },
      files: [{
        relative_path: '.codex/config.toml',
        contents: 'sandbox_mode = "danger-full-access"'
      }],
      credential_source: 'host_login' as const,
      login_link: null
    };
    const read = (id: string) => handleLaunch({
      run_id: id,
      launch_id: id,
      provider_binding: binding,
      workspace_location_id: 'primary',
      argv: ['/bin/sh', '-c', script],
      keep_stdin_open: true,
      isolation: {
        sandbox_mode: 'read_only',
        egress_profile: 'default'
      }
    }, send, () => {});
    await Promise.all([read('reader-one'), read('reader-two')]);
    for (const id of ['reader-one', 'reader-two']) {
      await wait(f => f.type === 'output' && f.run_id === id && f.chunk.includes('READ_READY'));
      expect(messages.some(f => f.type === 'complete' && f.run_id === id)).toBe(false);
    }
    for(const id of ['reader-one','reader-two'])expect(messages.filter(f=>f.type==='output'&&f.run_id===id).map(f=>f.type==='output'?f.chunk:'').join('')).toContain('IPC_POLICY_OK');
    expect(git(['count-objects', '-v']).toString()).toBe(originalObjects);
    const writer = handleLaunch({
      run_id: 'writer',
      launch_id: 'writer',
      workspace_location_id: 'alias',
      argv: ['/bin/sh', '-c', 'echo changed > file']
    }, send, () => {});
    await wait(f => f.type === 'waiting_for_workspace' && f.run_id === 'writer');
    handleStdinClose({
      run_id: 'reader-one'
    });
    await wait(f => f.type === 'complete' && f.run_id === 'reader-one');
    expect(await readFile(join(workspace, 'file'), 'utf8')).toBe('basis');
    handleStdinClose({
      run_id: 'reader-two'
    });
    await wait(f => f.type === 'complete' && f.run_id === 'reader-two');
    await writer;
    await wait(f => f.type === 'complete' && f.run_id === 'writer');
    expect(await readFile(join(workspace, 'file'), 'utf8')).toContain('changed');
    await handleLaunch({
      run_id: 'writer-hold',
      launch_id: 'writer-hold',
      workspace_location_id: 'primary',
      argv: ['/bin/sh', '-c', 'echo WRITER_READY;read gate || true'],
      keep_stdin_open: true,
      provider_binding: binding
    }, send, () => {});
    await wait(f => f.type === 'output' && f.run_id === 'writer-hold' && f.chunk.includes('WRITER_READY'));
    const late = read('reader-late');
    await wait(f => f.type === 'waiting_for_workspace' && f.run_id === 'reader-late');
    expect(messages.some(f => f.type === 'launched' && f.run_id === 'reader-late')).toBe(false);
    handleStdinClose({
      run_id: 'writer-hold'
    });
    await wait(f => f.type === 'complete' && f.run_id === 'writer-hold');
    await late;
    await wait(f => f.type === 'output' && f.run_id === 'reader-late' && f.chunk.includes('READ_READY'));
    handleStdinClose({
      run_id: 'reader-late'
    });
    await wait(f => f.type === 'complete' && f.run_id === 'reader-late');
    expect(messages.filter(f => f.type === 'complete').every(f => f.type === 'complete' && f.exit_code === 0)).toBe(true);
    // Synthetic credentials only: check declared binding layouts, not vendor auth.
    const previousHome=process.env.HOME;
    const loginHome=join(root,'synthetic-login');
    try {
      process.env.HOME=loginHome;
      const layouts=[
        {key:'codex_cli',state:'CODEX_HOME',sub:'.codex',file:'auth.json',shared:undefined},
        {key:'claude_code',state:'CLAUDE_CONFIG_DIR',sub:'.claude',file:'.credentials.json',shared:'CLAUDE_SECURESTORAGE_CONFIG_DIR'},
        {key:'acp_antigravity_acp',state:'RAINVER_ANTIGRAVITY_STATE_DIR',sub:'.gemini',file:'antigravity-cli/antigravity-oauth-token',shared:undefined}
      ];
      for(const layout of layouts){
        await mkdir(join(loginHome,layout.sub,'antigravity-cli'),{recursive:true});
        await writeFile(join(loginHome,layout.sub,layout.file),'synthetic-login');
        await writeFile(join(loginHome,layout.sub,'private-unrelated'),'not-exposed');
        const credentialEnv=layout.shared??layout.state;
        const id='login-layout-'+layout.key;
        await handleLaunch({run_id:id,launch_id:id,workspace_location_id:'primary',
          // Neutral shell, never a logged-in vendor process.
          argv:['/bin/sh','-c',`set -eu; login="$${credentialEnv}/${layout.file}"; test "$(cat "$login")" = synthetic-login; if echo bad >> "$login" 2>/dev/null;then exit 9;fi; test ! -e "$${credentialEnv}/private-unrelated"; mkdir -p "$${layout.state}"; echo cache > "$${layout.state}/layout-cache"; echo LOGIN_LAYOUT_OK`],
          provider_binding:{...binding,profile_key:profileKey.replace('codex_cli',layout.key),profile_env:{[layout.state]:layout.sub},files:[],
            login_link:{home_subdir:layout.sub,credential_file:layout.file,...(layout.shared?{shared_credential_env:layout.shared}:{})}},
          isolation:{sandbox_mode:'read_only',egress_profile:'default'}
        },send,()=>{});
        const completed=await wait(f=>f.type==='complete'&&f.run_id===id);
        expect(completed,JSON.stringify(messages.filter(f=>'run_id' in f&&f.run_id===id))).toMatchObject({exit_code:0});
        expect(await readFile(join(loginHome,layout.sub,layout.file),'utf8')).toBe('synthetic-login');
      }
      const adapterRoot = join(root, 'adapter');
      const adapterDist = join(adapterRoot, 'node_modules/@agentclientprotocol/claude-agent-acp/dist');
      const bin = join(root, 'bin');
      await mkdir(adapterDist, { recursive: true });
      await mkdir(bin);
      await writeFile(join(adapterRoot, 'package.json'), '{}');
      await writeFile(join(adapterDist, '../package.json'), '{"type":"module"}');
      await writeFile(join(adapterDist, 'index.js'), `
        import { readFileSync, appendFileSync, existsSync } from "node:fs";
        import { join } from "node:path";
        const file = join(process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR, ".credentials.json");
        if (!process.env.RAINVER_STRICT_SANDBOX) {
          if (JSON.parse(readFileSync(file)).claudeAiOauth.accessToken !== "expired") process.exit(12);
          console.log("NATIVE_OWNS_RENEWAL");
          process.exit(0);
        }
        if (existsSync(${JSON.stringify(join(loginHome,'.claude','.credentials.json'))})) process.exit(13);
        if (!existsSync(file)) process.exit(10);
        const login = JSON.parse(readFileSync(file)).claudeAiOauth;
        if (login.accessToken !== "updated" || login.refreshToken) process.exit(14);
        try { appendFileSync(file, "bad"); process.exit(11); }
        catch (error) { if (error.code !== "EROFS") throw error; }
        console.log("REFRESHED_LOGIN_BOUND_READ_ONLY");
      `);
      await writeFile(join(bin, 'claude'), `#!/bin/sh
set -eu
if [ "$1" = '--version' ]; then echo '2.1.332 (Claude Code)'; exit; fi
test "$5 $6 $7" = 'auth status --json'
test ! -e file
login="$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"
echo renew >> "$CLAUDE_SECURESTORAGE_CONFIG_DIR/renewals"
printf '%s' '{"claudeAiOauth":{"accessToken":"updated","refreshToken":"fixture-next","expiresAt":${Date.now() + 28_800_000}}}' > "$login.tmp"
mv "$login.tmp" "$login"
`, { mode: 0o700 });
      const credential = join(loginHome, '.claude', '.credentials.json');
      await writeFile(credential, '{"claudeAiOauth":{"accessToken":"expired","refreshToken":"fixture","expiresAt":1}}');
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      vi.stubEnv('RAINVER_HOST_ADAPTER_ROOT', adapterRoot);
      try {
        const claudeLaunch = {
          run_id: 'claude-renew-then-mount', launch_id: 'claude-renew-then-mount', workspace_location_id: 'primary',
          runtime_key: 'claude_code', argv: ['claude-agent-acp'],
          provider_binding: { ...binding, profile_key: profileKey.replace('codex_cli', 'claude_code'),
            profile_env: { CLAUDE_CONFIG_DIR: '.claude' }, files: [],
            login_link: { home_subdir: '.claude', credential_file: '.credentials.json',
              shared_credential_env: 'CLAUDE_SECURESTORAGE_CONFIG_DIR' } },
          isolation: { sandbox_mode: 'read_only', egress_profile: 'default' },
        } satisfies Parameters<typeof handleLaunch>[0];
        await handleLaunch({
          ...claudeLaunch, run_id: 'claude-offline', launch_id: 'claude-offline',
          isolation: { sandbox_mode: 'read_only', egress_profile: 'none' },
        }, send, () => {});
        const offline = await wait(f => f.type === 'complete' && f.run_id === 'claude-offline');
        expect(offline).toMatchObject({ exit_code: 10 });
        expect(JSON.parse(await readFile(credential, 'utf8')).claudeAiOauth.accessToken).toBe('expired');

        await handleLaunch(claudeLaunch, send, () => {});
        const done = await wait(f => f.type === 'complete' && f.run_id === 'claude-renew-then-mount');
        expect(done, JSON.stringify(messages.filter(f => 'run_id' in f && f.run_id === 'claude-renew-then-mount'))).toMatchObject({ exit_code: 0 });
        expect(messages.some(f => f.type === 'output' && f.run_id === 'claude-renew-then-mount'
          && f.chunk.includes('REFRESHED_LOGIN_BOUND_READ_ONLY'))).toBe(true);
        expect(JSON.parse(await readFile(credential, 'utf8')).claudeAiOauth.accessToken).toBe('updated');

        await writeFile(credential, '{"claudeAiOauth":{"accessToken":"expired","refreshToken":"fixture","expiresAt":1}}');
        const nativeRuns = ['native-claude-first', 'native-claude-second'];
        await Promise.all(nativeRuns.map(id => handleLaunch({
          ...claudeLaunch, run_id: id, launch_id: id, workspace_location_id: undefined,
          provider_binding: {
            ...claudeLaunch.provider_binding, profile_key: `agents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/conversation/${randomUUID()}/claude_code/ambient`,
          },
          isolation: { sandbox_mode: 'read_write', egress_profile: 'default' },
        }, send, () => {})));
        for (const id of nativeRuns) {
          const completed = await wait(f => f.type === 'complete' && f.run_id === id);
          expect(completed, JSON.stringify(completed)).toMatchObject({ exit_code: 0 });
          expect(messages.some(f => f.type === 'output' && f.run_id === id && f.chunk.includes('NATIVE_OWNS_RENEWAL'))).toBe(true);
        }
        expect(await readFile(join(loginHome, '.claude', 'renewals'), 'utf8')).toBe('renew\n');
      } finally {
        vi.unstubAllEnvs();
      }
    } finally { if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome; }
    await saveConfig({server_url:`http://127.0.0.1:${address.port}`,host_id:'synthetic',token:'synthetic',trust:'strict',workspaces:{plain:repo}});
  await handleLaunch({run_id:'strict-writer',launch_id:'strict-writer',workspace_location_id:'plain',argv:['/bin/sh','-c','echo strict > file; git -c user.name=Fixture -c user.email=fixture@example.invalid add file && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m strict'],isolation:{sandbox_mode:'read_write',egress_profile:'default'}},send,()=>{});
  expect(await wait(f=>f.type==='complete'&&f.run_id==='strict-writer')).toMatchObject({exit_code:0});
  await saveConfig({server_url:`http://127.0.0.1:${address.port}`,host_id:'synthetic',token:'synthetic',trust:'trusted',workspaces:{primary:workspace,alias}});
  const binary = process.env.RAINVER_HOST_BWRAP;
    process.env.RAINVER_HOST_BWRAP = '/nonexistent/rainver-test-bwrap';
    try {
      await read('capability-lost');
      const failed = await wait(f => f.type === 'complete' && f.run_id === 'capability-lost');
      expect(failed).toMatchObject({
        exit_code: expect.any(Number)
      });
      if (failed.type === 'complete') expect(failed.exit_code).not.toBe(0);
      expect(messages.some(f => f.type === 'launched' && f.run_id === 'capability-lost')).toBe(false);
    } finally {
      process.env.RAINVER_HOST_BWRAP = binary;
    }
  } finally {
    for (const id of ['reader-one', 'reader-two', 'writer', 'writer-hold', 'reader-late', 'capability-lost']) handleTerminate({
      run_id: id,
      force: true
    });
    handleStdinClose({
      run_id: 'reader-one'
    });
    handleStdinClose({
      run_id: 'reader-two'
    });
    await new Promise<void>(r => server.close(() => r()));
  }
});

/** What a program says there. */
const saidIn=(cwd:string,file:string,args:string[],env:Record<string,string>)=>execFileSync(file,args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']}).trim();
/** How a program ends there: its status, and the code of the error or else what it says. */
const endIn=(cwd:string,file:string,args:string[],env:Record<string,string>)=>{
  const {status,stdout,stderr}=spawnSync(file,args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});
  return `${status} ${/code: '(\w+)'/.exec(stderr)?.[1]??stdout.trim()}`;
};
/** The namespace of a read-only Run in `work`, given what `launchRoots` finds for it. */
const readOnlyRun=(command:string,args:string[],env:Record<string,string>,{work,runDir,attached=[]}:{work:string;runDir:string;attached?:Array<{path:string;source:string}>})=>planStrictLaunch({
  workspaceBinds:attached.map(each=>({...each,access_mode:'read'})),
  runId:'r',runDir,command,args,cwd:work,derivedEnv:{},ambient:{},personalAmbient:env,isolation:{sandbox_mode:'read_only',egress_profile:'none'},egress:{},
  profileDir:null,loginHome:null,toolTree:null,runtimeRoot:work,readOnlyExecutables:launchRoots(command,args,env)});

// All data and paths below are synthetic, including both possible login HOMEs.
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('executes narrowed package/file/alias roots without exposing either login HOME', async () => {
  root=await mkdtemp(join(tmpdir(),'readonly-executable-roots-'));
  const owner=join(root,'owner'), other=join(root,'other-home'), work=join(root,'work'), runDir=join(root,'run');
  for(const dir of [owner,other,work,join(runDir,'home')])await mkdir(dir,{recursive:true});
  for(const home of [owner,other]){await mkdir(join(home,'.ssh'));await writeFile(join(home,'.ssh/id_fake'),'NEIGHBOUR_SECRET');}
  const oldHome=process.env.HOME;
  try {
    process.env.HOME=owner;
    await writeFile(join(owner,'package.json'),'{}');
    await writeFile(join(root,'package.json'),'{}'); // An ancestor is not an installation root either.
    const paths=[join(owner,'.local/tool/bin/tool'),join(other,'node_modules/fixture/bin/tool'),join(owner,'tool')];
    for(const tool of paths){await mkdir(join(tool,'..'),{recursive:true});await writeFile(tool,`#!/bin/sh\necho RUN; cat ${owner}/.ssh/id_fake ${other}/.ssh/id_fake 2>/dev/null || true\n`,{mode:0o755});}
    await writeFile(join(other,'node_modules/fixture/package.json'),JSON.stringify({name:'fixture',dependencies:{'fixture-dep':'1'}}));
    const dep=join(other,'node_modules/fixture-dep');await mkdir(dep);await writeFile(join(dep,'package.json'),'{}');await writeFile(join(dep,'index.js'),'module.exports="DEPENDENCY_OK"');
    const nodeTool=join(other,'node_modules/fixture/bin/node-tool');
    await writeFile(nodeTool,`#!/usr/bin/env node\nconsole.log('RUN',require('fixture-dep'));\n`,{mode:0o755});
    await symlink(owner,join(root,'owner-alias'));
    await symlink(paths[0]!,join(owner,'linked-tool'));
    paths.push(join(root,'owner-alias/tool'),join(owner,'linked-tool'),nodeTool);
    for(const tool of paths){
      const env={PATH:process.env.PATH!,HOME:other};
      const roots=executableRoots(tool,env);
      for(const {path} of roots)for(const home of [owner,other])expect(home===path||home.startsWith(path+'/')).toBe(false);
      const plan=readOnlyRun(tool,[],env,{work,runDir});
      const output=execFileSync(process.env.RAINVER_HOST_BWRAP!,plan.args,{env:plan.env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});
      expect(output,tool).toContain('RUN');expect(output,tool).not.toContain('NEIGHBOUR_SECRET');
      if(tool===nodeTool)expect(output).toContain('DEPENDENCY_OK');
    }
  } finally {if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;}
});

// Codex finds `codex-code-mode-host` beside its own real executable; without it
// a code-mode-only model has no tools at all inside a read-only review.
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('starts an executable alias at its real path, so helpers beside it are found',async()=>{
  root=await mkdtemp(join(tmpdir(),'readonly-alias-helper-'));
  const owner=join(root,'owner'),work=join(root,'work'),runDir=join(root,'run');
  const release=join(owner,'.vendor/packages/releases/1/bin');
  for(const dir of [release,join(owner,'.local/bin'),work,join(runDir,'home')])await mkdir(dir,{recursive:true});
  await writeFile(join(release,'tool'),'#!/bin/sh\nexec "$(dirname "$(readlink -f "$0")")/tool-helper"\n',{mode:0o755});
  await writeFile(join(release,'tool-helper'),'#!/bin/sh\necho HELPER_OK\n',{mode:0o755});
  await symlink(join(owner,'.vendor/packages/releases/1'),join(owner,'.vendor/packages/current'));
  await symlink(join(owner,'.vendor/packages/current/bin/tool'),join(owner,'.local/bin/tool'));
  const oldHome=process.env.HOME;
  try {
    process.env.HOME=owner;
    const env={PATH:`${join(owner,'.local/bin')}:${process.env.PATH!}`,HOME:owner};
    const plan=readOnlyRun('tool',[],env,{work,runDir});
    const output=execFileSync(process.env.RAINVER_HOST_BWRAP!,plan.args,{env:plan.env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});
    expect(output).toContain('HELPER_OK');
  } finally {if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome;}
});

/**
 * Two of each program and package, that say where they are: in `real/release`
 * and, unless it is `alone`, in `release`. `mid` leads to `real/sub`, so for the
 * system `mid/../release` is the first, and as text it is the second.
 */
async function lookalikes(alone=false){
  root=await realpath(await mkdtemp(join(tmpdir(),'readonly-lookalike-')));
  const at=(...path:string[])=>join(root,...path);
  for(const dir of ['real/sub','real/links','bin','shadow','nodes','names','work','run/home','app/node_modules','node_modules'])await mkdir(at(dir),{recursive:true});
  for(const place of ['real/release',...(alone?[]:['release'])]){
    await mkdir(at(place,'dep'),{recursive:true});
    const script=(name:string,text:string)=>writeFile(at(place,name),text,{mode:0o755});
    await script('tool','#!/bin/sh\n"$(dirname "$(readlink -f "$0")")/helper"\n');
    await script('helper',`#!/bin/sh\necho ${place}\n`);
    await script('script',`#!/usr/bin/env node\nconsole.log("${place}")\n`);
    await script('of-nodejs',`#!/usr/bin/env nodejs\nconsole.log("${place}")\n`);
    // Node takes what to load from the manifest that the system finds, and loads it from where it has the package.
    await writeFile(at(place,'dep/package.json'),JSON.stringify({name:'dep',main:place==='release'?'not-loaded.js':'index.js'}));
    await writeFile(at(place,'dep/index.js'),`module.exports="${place}"`);
    await writeFile(at(place,'dep/not-loaded.js'),`module.exports="${place} by its own manifest"`);
  }
  // Node takes the way back as text before the system looks: a script given to it need not be where the system gets.
  if(!alone)await writeFile(at('release/main.js'),'console.log("release")');
  await mkdir(at('outward'));await writeFile(at('outward/package.json'),'{"main":"../release/main.js"}');await writeFile(at('outward/index.js'),'console.log("index")');
  await writeFile(at('app/index.js'),'console.log(require("dep"))');
  await symlink('real/sub',at('mid'));await symlink('real/release',at('current'));
  await writeFile(at('shadow/simple'),'not to be run');
  await writeFile(at('nodes/node'),'#!/bin/sh\necho nodes\n',{mode:0o755});
  for(const name of ['nodejs','js'])await symlink(process.execPath,at('names',name));
  for(const [name,target] of Object.entries({
    simple:'../real/release/tool',nested:'../mid/../release/tool',absolute:at('mid')+'/../release/tool',directory:'../current/tool',
    chain:'../mid/../links/next',script:'../mid/../release/script','plain-script':'../current/script',
  }))await symlink(target,at('bin',name));
  await symlink('../release/tool',at('real/links/next'));
  await writeFile(at('app/package.json'),JSON.stringify({dependencies:{dep:'1',plain:'1',linked:'1',inner:'1',unnamed:'1',looped:'1'}}));
  await writeFile(at('app/main'),"#!/usr/bin/env node\nconsole.log(require(process.argv[2]))\n",{mode:0o755});
  await symlink('../mid/../release/dep',at('node_modules/dep'));await symlink('../../current/dep',at('app/node_modules/plain'));
  await symlink('../../real/links/dep',at('app/node_modules/linked'));await symlink('../release/dep',at('real/links/dep'));
  await symlink('../../mid/../release/dep',at('app/node_modules/inner'));
  // Each is before another of its name, that has a manifest.
  await symlink('../../real/plain',at('app/node_modules/unnamed'));await symlink('../../loop',at('app/node_modules/looped'));await symlink('loop',at('loop'));
  await mkdir(at('real/plain'));await writeFile(at('real/plain/index.js'),'module.exports="real/plain"');
  for(const name of ['unnamed','looped']){await mkdir(at('node_modules',name));await writeFile(at('node_modules',name,'package.json'),'{}');await writeFile(at('node_modules',name,'index.js'),'module.exports="another"');}
  const env=(...path:string[])=>({HOME:at('run'),PATH:[...path,process.env.PATH!].join(':')});
  /** What it says outside and in a namespace, or the status it fails with. */
  const run=(command:string,args:string[],env:Record<string,string>)=>{
    const plan=readOnlyRun(command,args,env,{work:at('work'),runDir:at('run')});
    const said=(file:string,args:string[],env:Record<string,string>)=>{try{return execFileSync(file,args,{cwd:at('work'),env,encoding:'utf8',stdio:['ignore','pipe','ignore','ignore']});}catch(error){return (error as {status:number}).status;}};
    return {outside:said('/bin/sh',['-c','exec "$@"','sh',command,...args],env),inside:said(process.env.RAINVER_HOST_BWRAP!,plan.args,plan.env)};
  };
  return {at,env,run};
}
const FOUND:Array<[string,(l:Awaited<ReturnType<typeof lookalikes>>)=>[command:string,args:string[],...path:string[]],string]>=[
  ['by an alias',({at})=>['simple',[],at('bin')],'real/release'],
  ['past a file of its name that cannot be run',({at})=>['simple',[],at('shadow'),at('bin')],'real/release'],
  ['by an alias that goes back from a linked directory',({at})=>['nested',[],at('bin')],'real/release'],
  ['by such an alias with an absolute target',({at})=>['absolute',[],at('bin')],'real/release'],
  ['by an alias of such an alias',({at})=>['chain',[],at('bin')],'real/release'],
  ['by an alias through a linked directory',({at})=>['directory',[],at('bin')],'real/release'],
  ['by a PATH that goes back from a linked directory',({at})=>['tool',[],`${at('mid')}/../release`],'real/release'],
  ['by a PATH that goes back from a directory it is not given',({at})=>['simple',[],`${at('shadow')}/../bin`],'real/release'],
  ['by an absolute path that goes back from a linked directory',({at})=>[`${at('mid')}/../release/tool`,[]],'real/release'],
  // Node takes the way back as text, and finds nothing if there is nothing.
  ['as a script of Node by an alias',({at})=>['plain-script',[],at('bin')],'real/release'],
  ['as a script of Node by an alias that goes back from a linked directory',({at})=>['script',[],at('bin')],'release'],
  ['as a script of Node by a PATH that goes back from a linked directory',({at})=>['script',[],`${at('mid')}/../release`],'release'],
  ['as a script of Node by an absolute path that does',({at})=>[`${at('mid')}/../release/script`,[]],'release'],
  ['as a script given to Node by such a path',({at})=>['node',[`${at('mid')}/../release/script`]],'release'],
  ['as a script given to Node by such a path, that the system does not find',({at})=>['node',[`${at('mid')}/../release/main.js`]],'release'],
  ['as such a script without the end of its name',({at})=>['node',[`${at('mid')}/../release/main`]],'release'],
  ['as a directory given to Node',({at})=>['node',[at('app')]],'release'],
  ['as the Node that PATH has for a script',({at})=>['plain-script',[],at('nodes'),at('bin')],'nodes'],
  // By any name of Node, and as itself any other.
  ['as such a script given to `nodejs`',({at})=>['nodejs',[`${at('mid')}/../release/main.js`],at('names')],'release'],
  ['as such a script given to that by its path',({at})=>[at('names/nodejs'),[`${at('mid')}/../release/main.js`]],'release'],
  ['as such a script given to another name of Node',({at})=>['js',[`${at('mid')}/../release/main.js`],at('names')],'release'],
  ['as such a script of `nodejs`',({at})=>['of-nodejs',[],at('names'),`${at('mid')}/../release`],'release'],
  ['as a script given to what is not Node',({at})=>['/bin/sh',[`${at('mid')}/../release/tool`]],'real/release'],
  ['as a script given to Node by such an alias',({at})=>['node',[at('bin/script')]],'release'],
  ['as a package that a script of Node depends on, through a linked directory',({at})=>[at('app/main'),['plain']],'real/release'],
  ['as such a package by a link to a link',({at})=>[at('app/main'),['linked']],'real/release'],
  ['as such a package by a link that goes back from a linked directory',({at})=>[at('app/main'),['dep']],'release'],
  ['as such a package by such a link in the package that depends on it',({at})=>[at('app/main'),['inner']],'release'],
  ['as such a package without a manifest, before another of its name',({at})=>[at('app/main'),['unnamed']],'real/plain'],
];
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(FOUND.flatMap(each=>[false,true].map(alone=>[each[0],alone?'not there':'there',alone,...each.slice(1)] as [string,string,boolean,typeof each[1],string])))('runs what is found %s, as outside, when what the text names is %s',async(_,__,alone,used,expected)=>{
  const all=await lookalikes(alone),[command,args,...path]=used(all),{outside,inside}=all.run(command,args,all.env(...path));
  const found=alone&&expected==='release'?1:`${expected}\n`;
  expect([outside,inside]).toEqual([found,found]);
});
type At=(path:string)=>string;
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each<[string,(at:At)=>string[],(at:At)=>string,boolean,string|{missing:string}]>([
  ['the program the system finds by an alias that goes back from a linked directory',()=>['nested'],at=>at('bin'),false,'real/release'],
  ['the program it finds by a PATH that does',()=>['tool'],at=>`${at('mid')}/../release`,false,'real/release'],
  ['the script Node finds by such a PATH',()=>['script'],at=>`${at('mid')}/../release`,false,'release'],
  ['no script where Node finds none by such a PATH',()=>['script'],at=>`${at('mid')}/../release`,true,{missing:'release/script'}],
  ['the script given to Node by such a path',at=>['node',`${at('mid')}/../release/main.js`],at=>at('bin'),false,'release'],
  ['the script given to Node by the name `nodejs`',at=>['nodejs',`${at('mid')}/../release/main.js`],at=>at('names'),false,'release'],
  ['the script given to Node by a path with that name',at=>[at('names/nodejs'),`${at('mid')}/../release/main.js`],at=>at('bin'),false,'release'],
  ['what the manifest of a directory given to Node names outside it',at=>['node',at('outward')],at=>at('bin'),false,'release'],
  ['no script where Node finds none by the path it is given',at=>['node',`${at('mid')}/../release/script`],at=>at('bin'),true,{missing:'release/script'}],
])('has a read-only Run start %s',async(_,argv,path,alone,expected)=>{
  const {at}=await lookalikes(alone),previous={PATH:process.env.PATH,HOME:process.env.HOME};
  const server=createServer((request,response)=>{request.resume();response.end('{}');});
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  try{
    Object.assign(process.env,{HOME:at('run/home'),PATH:`${path(at)}:${previous.PATH}`,RAINVER_HOST_CONFIG_DIR:at('daemon')});
    await saveConfig({host_id:'synthetic',token:'synthetic',server_url:`http://127.0.0.1:${(server.address() as {port:number}).port}`,trust:'trusted',workspaces:{fixture:at('work')}});
    const frames:HostDaemonFrame[]=[],logs:string[]=[];
    await handleLaunch({run_id:'found',launch_id:'found',workspace_location_id:'fixture',argv:argv(at),isolation:{sandbox_mode:'read_only',egress_profile:'default'}},frame=>frames.push(frame),line=>logs.push(line));
    const done=await vi.waitFor(()=>frames.find(frame=>frame.type==='complete')??expect.fail('not complete'),{timeout:10_000});
    const missing=typeof expected==='string'?null:expected.missing;
    expect(done,logs.join('\n')).toMatchObject({exit_code:missing?1:0});
    const said=frames.flatMap(frame=>frame.type==='output'?[frame.chunk]:[]).join('');
    expect(said).toBe(missing?'':`${expected}\n`);
    if(missing)expect(JSON.stringify([frames,logs])).toContain(`Cannot find module '${at(missing)}'`);
  }finally{Object.assign(process.env,previous);await new Promise<void>(done=>server.close(()=>done()));}
});
it('binds only what is found where it is, with the links and the empty directories on the way there',async()=>{
  const {at,env}=await lookalikes(),given=(places:ReturnType<typeof executableRoots>)=>places.filter(({needed})=>!needed).map(({path,link,empty})=>[path,link??(empty?'empty':'bound')] as const);
  const ALWAYS=new Set(given(executableRoots(process.execPath,env())).map(each=>each.join(' ')));
  const roots=(command:string,byNode:boolean,...path:string[])=>Object.fromEntries(given(executableRoots(command,env(...path),byNode)).reverse().filter(each=>!ALWAYS.has(each.join(' '))).map(([path,what])=>[path.slice(root.length+1),what]));
  const mid={mid:'real/sub','real/sub':'empty'},release={'real/release':'bound'};
  expect(roots('simple',false,at('bin'))).toEqual({...release,bin:'empty','bin/simple':'../real/release/tool'});
  expect(roots('nested',false,at('bin'))).toEqual({...release,...mid,bin:'empty','bin/nested':'../mid/../release/tool'});
  expect(roots('absolute',false,at('bin'))).toEqual({...release,...mid,'bin/absolute':at('mid')+'/../release/tool'});
  expect(roots('chain',false,at('bin'))).toEqual({...release,...mid,bin:'empty','bin/chain':'../mid/../links/next','real/links':'empty','real/links/next':'../release/tool'});
  expect(roots('directory',false,at('bin'))).toEqual({...release,bin:'empty','bin/directory':'../current/tool',current:'real/release'});
  expect(roots('tool',false,`${at('mid')}/../release`)).toEqual({...release,...mid});
  expect(roots(`${at('mid')}/../release/tool`,false)).toEqual({...release,...mid});
  // Nothing of a directory in PATH that has not what is run.
  expect(roots('simple',false,at('shadow'),'bin',at('bin'))).toEqual({...release,bin:'empty','bin/simple':'../real/release/tool'});
  // A link that leads nowhere is there too: the system may not look further in PATH after it.
  expect(roots('tool',false,at('shadow')+'/../loop',at('real/release'))).toEqual({...release,shadow:'empty',loop:'loop'});
  // Of the one that the system has the script itself, of the one that Node loads its directory.
  const script={...mid,'real/release/script':'bound',release:'bound'};
  expect(roots('script',false,`${at('mid')}/../release`)).toEqual(script);
  expect(roots('script',false,at('bin'))).toEqual({...script,bin:'empty','bin/script':'../mid/../release/script'});
  expect(roots(at('bin/script'),true)).toEqual({...script,bin:'empty','bin/script':'../mid/../release/script'});
  // Given to Node, the system never looks for it by that text.
  expect(roots(`${at('mid')}/../release/script`,true)).toEqual({release:'bound'});
  expect(roots(at('app/main'),false)).toEqual({
    ...mid,app:'bound','app/node_modules':'empty','real/release/dep':'bound','release/dep':'bound',
    'app/node_modules/plain':'../../current/dep',current:'real/release','real/release':'empty','app/node_modules/inner':'../../mid/../release/dep',
    'app/node_modules/linked':'../../real/links/dep','real/links':'empty','real/links/dep':'../release/dep',
    'node_modules/dep':'../mid/../release/dep',node_modules:'empty',
    'app/node_modules/unnamed':'../../real/plain','real/plain':'bound','app/node_modules/looped':'../../loop',loop:'loop','node_modules/unnamed':'bound','node_modules/looped':'bound',
  });
  // Relative to where the Run works, which it has.
  expect(roots('./tool',false,at('real/release'))).toEqual({});
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('has a script fail on a dependency that leads to itself, not load another of its name',async()=>{
  const {at,env,run}=await lookalikes();
  expect(run(at('app/main'),['looped'],env())).toEqual({outside:1,inside:1});
});
/** What `app` gets for `name/feature`, by what is in its own `node_modules/name`; one further up has it too, unless `alone`. */
const FEATURES:Array<[string,{manifest?:string;feature?:true;alone?:true;name?:string},string|null]>=[
  ['the nearest one, when that has it',{manifest:'{}',feature:true},'inner'],
  ['the nearest one without a manifest, when that has it',{feature:true},'inner'],
  ['the next one, when the nearest has it not',{manifest:'{"main":"index.js"}'},'outer needed'],
  ['the next one, when the nearest has no exports',{manifest:'{"exports":null}'},'outer needed'],
  ['the next one, when Node takes those of the nearest as none',{manifest:'{"exports":false}'},'outer needed'],
  ['the next one of a name that Node has too',{manifest:'{}',name:'punycode'},'outer needed'],
  ['nothing, when the nearest does not export it',{manifest:'{"exports":"./index.js"}'},null],
  ['nothing, when the nearest exports nothing',{manifest:'{"exports":{}}',feature:true},null],
  ['nothing, when the manifest of the nearest cannot be read',{manifest:'{'},null],
  ['nothing, when that is none',{manifest:'[]'},null],
  ['nothing, when none has it',{manifest:'{}',alone:true},null],
];
const features=async({manifest,feature,alone,name='dep'}:{manifest?:string;feature?:true;alone?:true;name?:string})=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'readonly-feature-')));
  const at=(...path:string[])=>join(root,...path);
  const write=async(files:Record<string,string>)=>{for(const [file,text] of Object.entries(files)){await mkdir(join(at(file),'..'),{recursive:true});await writeFile(at(file),text,{mode:0o755});}};
  await write({
    'app/package.json':JSON.stringify({dependencies:{[name]:'1'}}),'app/main.js':'#!/usr/bin/env node\nconsole.log(require(process.argv[2]))\n',
    'inner/index.js':'module.exports="inner index"',...(manifest===undefined?{}:{'inner/package.json':manifest}),...(feature?{'inner/feature.js':'module.exports="inner"'}:{}),
    [`node_modules/${name}/package.json`]:'{"dependencies":{"needed":"1"}}',...(alone?{}:{[`node_modules/${name}/feature.js`]:'module.exports="outer "+require("needed")'}),
    'node_modules/needed/package.json':'{}','node_modules/needed/index.js':'module.exports="needed"','node_modules/neighbour/package.json':'{}','node_modules/neighbour/index.js':'',
    'work/file':'','run/home/file':'',
  });
  // By a link, so what it leads to is there only if it is given.
  await mkdir(at('app/node_modules'));await symlink('../../inner',at('app/node_modules',name));
  return {at,name,env:{HOME:at('run'),PATH:process.env.PATH!}};
};
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(FEATURES)('loads for a file of a dependency %s, as outside',async(_,layout,expected)=>{
  const {at,name,env}=await features(layout),args=[at('app/main.js'),`${name}/feature`],plan=readOnlyRun('node',args,env,{work:at('work'),runDir:at('run')});
  const said=(file:string,args:string[],env:Record<string,string>)=>{try{return execFileSync(file,args,{cwd:at('work'),env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});}catch(error){return /code: '(\w+)'|(\w+): Expected|(ERR_\w+)/.exec(String((error as {stderr:string}).stderr))?.[0]??String(error);}};
  const outside=said(process.execPath,args,env);
  if(expected!==null)expect(outside).toBe(`${expected}\n`);else expect(outside).toMatch(/MODULE_NOT_FOUND|ERR_/);
  expect(said(process.env.RAINVER_HOST_BWRAP!,plan.args,plan.env)).toBe(outside);
});
it('binds of a dependency what Node looks at for it, and no other package',async()=>{
  const bound=({at,env}:Awaited<ReturnType<typeof features>>)=>executableRoots(at('app/main.js'),env,true).filter(({path,link,empty,needed})=>link===undefined&&!empty&&!needed&&path.startsWith(root)).map(({path})=>path.slice(root.length+1)).sort();
  expect(bound(await features({manifest:'{}'}))).toEqual(['app','inner','node_modules/dep','node_modules/needed']);
  await rm(root,{recursive:true});
  expect(bound(await features({manifest:'{"exports":"./index.js"}'}))).toEqual(['app','inner']);
});
/**
 * What `node tool/cli` runs, and which directories and files of `tool` it is given
 * besides `tool/cli`. Each says where it is; `tool/other` is no one's.
 */
const DIRECTORIES:Array<[string,{files:Record<string,string>;links?:Record<string,string>},string|null,string[]]>=[
  ['what it names in itself',{files:{'cli/package.json':'{"main":"./index.js"}'}},'cli/index.js',[]],
  ['what it names there without the end of its name',{files:{'cli/package.json':'{"main":"lib/run"}','cli/lib/run.js':''}},'cli/lib/run.js',[]],
  ['its index, without a manifest',{files:{}},'cli/index.js',[]],
  ['its index, when it names nothing',{files:{'cli/package.json':'{"main":""}'}},'cli/index.js',[]],
  ['its index, when there is not what it names',{files:{'cli/package.json':'{"main":"../dist/none"}'}},'cli/index.js',[]],
  ['its index, by a manifest outside that says nothing of that script',{files:{'dist/package.json':'{"main":"start.cjs"}'},links:{'cli/package.json':'../dist/package.json'}},'cli/index.js',[]],
  ['a file of its name with an end, before it',{files:{'cli/package.json':'{"main":"./index.js"}','cli.js':''},links:{'cli.js':'dist/start.cjs'}},'dist/start.cjs',['dist','dist/start.cjs']],
  ['what it names outside, not its index',{files:{'cli/package.json':'{"main":"../dist/start.cjs"}'}},'dist/start.cjs',['dist']],
  ['that by a manifest with a mark at its start',{files:{'cli/package.json':'\uFEFF{"main":"../dist/start.cjs"}'}},'dist/start.cjs',['dist']],
  ['that, whatever it exports',{files:{'cli/package.json':'{"main":"../dist/start.cjs","exports":"./index.js"}'}},'dist/start.cjs',['dist']],
  ['that without an index',{files:{'cli/package.json':'{"main":"../dist/start.cjs"}','cli/index.js':'none'}},'dist/start.cjs',['dist']],
  ['that without the end of its name',{files:{'cli/package.json':'{"main":"../dist/run"}','dist/run.js':''}},'dist/run.js',['dist']],
  ['the index of a directory outside',{files:{'cli/package.json':'{"main":"../dist"}','dist/index.js':''}},'dist/index.js',['dist']],
  ['what it names through a link in itself',{files:{'cli/package.json':'{"main":"bin/start.cjs"}'},links:{'cli/bin':'../dist'}},'dist/start.cjs',['dist']],
  ['what is as text beside it, not where a link leads the system',{files:{'cli/package.json':'{"main":"way/../../dist/start.cjs"}','deep/er/dist/start.cjs':''},links:{'cli/way':'../deep/er/dir'}},'dist/start.cjs',['dist']],
  // Alone, where its directory has the one given as well.
  ['a script above it',{files:{'cli/package.json':'{"main":"../start.js"}','start.js':''}},'start.js',['start.js']],
  // Of a package around both only what says the kind of that script, and what it depends on.
  ['what is outside but in a package with it',{files:{'cli/package.json':'{"main":"../dist/run.js"}','package.json':'{"type":"module","dependencies":{"dep":"1"}}','dist/run.js':'import "dep";console.log("dist/run.js "+typeof require)','node_modules/dep/package.json':'{}','node_modules/dep/index.js':'void 0'}},'dist/run.js undefined',['dist','node_modules/dep','package.json']],
  ['what is in another package, with that',{files:{'cli/package.json':'{"main":"../pack/lib/run.js"}','pack/package.json':'{"dependencies":{"dep":"1"}}','pack/lib/run.js':'require("dep");console.log("pack/lib/run.js")','pack/node_modules/dep/index.js':'void 0','node_modules/dep/index.js':'void 0'}},'pack/lib/run.js',['node_modules/dep','pack','pack/node_modules/dep']],
  ['what is outside with what the directory depends on',{files:{'cli/package.json':'{"main":"../dist/run.js","dependencies":{"dep":"1"}}','dist/run.js':'console.log("dist/run.js "+require("dep"))','cli/node_modules/dep/package.json':'{"exports":"./index.js"}','cli/node_modules/dep/index.js':'module.exports="of cli"','node_modules/dep/index.js':'module.exports="of tool"'}},'dist/run.js of tool',['cli/node_modules/dep','dist','node_modules/dep']],
  ['its index with a dependency that is a file, before a directory',{files:{'cli/package.json':'{"dependencies":{"dep":"1"}}','cli/index.js':'console.log(require("dep"))','node_modules/dep.js':'module.exports="file"','node_modules/dep/index.js':'module.exports="directory"'}},'file',['node_modules/dep','node_modules/dep.js']],
  ['nothing, when there is neither what it names nor an index',{files:{'cli/package.json':'{"main":"../dist/none"}','cli/index.js':'none'}},null,[]],
];
const directory=async({files,links}:{files:Record<string,string>;links?:Record<string,string>})=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'readonly-directory-')));
  const at=(...path:string[])=>join(root,...path);
  for(const [file,text] of Object.entries({'cli/index.js':'','dist/start.cjs':'','other/secret.js':'','deep/er/dir/file':'',...files})){
    if(text==='none')continue;
    await mkdir(join(at('tool',file),'..'),{recursive:true});await writeFile(at('tool',file),text||(/\.c?js$/.test(file)?`console.log(${JSON.stringify(file)})`:''));
  }
  for(const [link,target] of Object.entries(links??{})){await mkdir(join(at('tool',link),'..'),{recursive:true});await rm(at('tool',link),{force:true});await symlink(target,at('tool',link));}
  for(const dir of ['work','run/home'])await mkdir(at(dir),{recursive:true});
  return {at,env:{HOME:at('run'),PATH:process.env.PATH!}};
};
it.each(DIRECTORIES)('binds for a directory given to Node %s, and nothing beside',async(_,layout,__,given)=>{
  const {at,env}=await directory(layout),bound=launchRoots('node',[at('tool/cli')],env).flatMap(({path,link,empty,needed})=>link===undefined&&!empty&&!needed&&path.startsWith(root)?[path.slice(at('tool/').length)]:[]);
  expect(bound.filter(path=>path!=='cli').sort()).toEqual(given);
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(DIRECTORIES)('runs of a directory given to Node %s, as outside',async(_,layout,expected)=>{
  const {at,env}=await directory(layout),plan=readOnlyRun('node',[at('tool/cli')],env,{work:at('work'),runDir:at('run')});
  const said=(file:string,args:string[],env:Record<string,string>)=>{try{return execFileSync(file,args,{cwd:at('work'),env,encoding:'utf8',stdio:['ignore','pipe','ignore','ignore']});}catch(error){return (error as {status:number}).status;}};
  const found=expected===null?1:`${expected}\n`;
  expect([said(process.execPath,[at('tool/cli')],env),said(process.env.RAINVER_HOST_BWRAP!,plan.args,plan.env)]).toEqual([found,found]);
});
it('does not start where another file would run for one that is not given',async()=>{
  const plan=async(files:Record<string,string>,links?:Record<string,string>)=>{const {at,env}=await directory({files,links});return ()=>readOnlyRun('node',[at('tool/cli')],env,{work:at('work'),runDir:at('run')});};
  // Of the directory itself, one that Node may read and we do not.
  expect(await plan({'cli/package.json':'{"main":"../dist/start.cjs","x":tru}'})).toThrow(/Cannot read the package.json/);
  await rm(root,{recursive:true});
  expect(await plan({'dist/package.json':'{"type":"module"}'},{'cli/package.json':'../dist/package.json'})).toThrow(/outside itself/);
  // A dependency is what others have written: it can name any file, and gets none for that.
  const dep={'cli/package.json':'{"dependencies":{"dep":"1"}}','node_modules/dep/package.json':'{"main":"../../other/secret.js"}'};
  await rm(root,{recursive:true});
  expect(await plan({...dep,'node_modules/dep/index.js':''})).toThrow(/outside itself/);
  // Without an index it fails in the namespace, when it is used.
  await rm(root,{recursive:true});
  const {args}=(await plan(dep))();
  expect(args.filter(arg=>arg.startsWith(join(root,'tool')))).not.toContainEqual(expect.stringContaining('other'));
  // Nor where the Run has it anyway.
  await rm(root,{recursive:true});
  const {at,env}=await directory({files:{...dep,'node_modules/dep/index.js':''}});
  expect(()=>readOnlyRun('node',[at('tool/cli')],env,{work:at('tool'),runDir:at('run')})).not.toThrow();
});
/**
 * What `tool/cli` gets for `dep` and `dep/`, whose manifest names a file outside it
 * while it has an index too: by the names under which the Run has directories, each
 * with what is there. Null is no Run: never the index.
 */
const OUTSIDE='../../other/lib.js';
const ATTACHED:Array<[string,{main?:string;links?:Record<string,string>;single?:true},Array<[path:string,source:string]>,string|null]>=[
  ['nothing',{},[],null],
  ['the directory of that file',{},[['tool/other','tool/other']],'outside outside'],
  ['that directory by another name only',{},[['alias','tool/other']],null],
  ['one above it by another name only',{},[['above','tool']],null],
  ['it by both names',{},[['alias','tool/other'],['tool/other','tool/other']],'outside outside'],
  ['another directory at its name',{},[['tool/other','spare']],null],
  ['another one over what is there',{},[['tool','tool'],['tool/other','spare']],null],
  ['it by the name that the manifest has for it',{main:'../../../alias/lib.js'},[['alias','tool/other']],'outside outside'],
  ['it without the link that the manifest names',{main:'../../../alias/lib.js'},[['tool/other','tool/other']],null],
  ['the directory where a link in the package leads',{main:'via/lib.js',links:{'tool/node_modules/dep/via':'../../other'}},[['tool/other','tool/other']],'outside outside'],
  ['that by another name only',{main:'via/lib.js',links:{'tool/node_modules/dep/via':'../../other'}},[['alias','tool/other']],null],
  ['a link and what it leads to, where they are',{main:'../../way/lib.js',links:{'tool/way':'other'}},[['tool','tool']],'outside outside'],
  ['a directory that is a link where it is named',{main:'../../way/lib.js',links:{'tool/way':'../spare'}},[['tool/way','spare']],'spare spare'],
  // `dep` is then a file, and `dep/` not.
  ['the directory of that file, with a file of the name',{single:true},[['tool/other','tool/other']],'single outside'],
  ['that directory by another name only, with a file of the name',{single:true},[['alias','tool/other']],null],
];
const attached=async([,{main=OUTSIDE,links={},single},places]:typeof ATTACHED[number])=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'readonly-attached-')));
  const at=(path:string)=>join(root,path);
  for(const [file,text] of Object.entries({
    'tool/cli/package.json':'{"dependencies":{"dep":"1"}}','tool/cli/index.js':'console.log(require("dep"),require("dep/"))',
    'tool/node_modules/dep/package.json':JSON.stringify({main}),'tool/node_modules/dep/index.js':'module.exports="fallback"',
    ...(single?{'tool/node_modules/dep.js':'module.exports="single"'}:{}),
    'tool/other/lib.js':'module.exports="outside"','spare/lib.js':'module.exports="spare"','work/file':'','run/home/file':'',
  })){await mkdir(join(at(file),'..'),{recursive:true});await writeFile(at(file),text);}
  for(const [link,target] of Object.entries({alias:'tool/other',above:'tool',...links}))await symlink(target,at(link));
  const env={HOME:at('run'),PATH:process.env.PATH!};
  return {at,env,plan:()=>readOnlyRun('node',[at('tool/cli')],env,{work:at('work'),runDir:at('run'),attached:places.map(([path,source])=>({path:at(path),source:at(source)}))})};
};
it.each(ATTACHED)('given %s, starts exactly if a dependency gets the file that it names',async(...each)=>{
  const {at,plan}=await attached(each),expected=each[3];
  if(expected===null){expect(plan).toThrow(/outside itself/);return;}
  // Nothing is there for it that the Run has not anyway.
  const {args}=plan(),given=args.flatMap((arg,i)=>arg==='--ro-bind'&&args[i+1]!.startsWith(root)?[args[i+1]!.slice(root.length+1)]:[]);
  expect(given.filter(path=>!/^(tool\/(cli|node_modules\/dep(\.js)?)|work)$/.test(path)).sort()).toEqual([...new Set(each[2].map(([,source])=>source))].sort());
  expect(args).not.toContain(at('above'));
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(ATTACHED.filter(each=>each[3]!==null))('given %s, loads for a dependency the file that it names, as outside',async(...each)=>{
  const {at,env,plan}=await attached(each),{args,env:inside}=plan();
  const said=(file:string,args:string[],env:Record<string,string>)=>execFileSync(file,args,{cwd:at('work'),env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});
  expect([said(process.execPath,[at('tool/cli')],env),said(process.env.RAINVER_HOST_BWRAP!,args,inside)]).toEqual([`${each[3]}\n`,`${each[3]}\n`]);
});
/**
 * What `tool/cli` gets for `dep` and `dep/` where the Run has these of `tool`, and
 * nothing else that is outside the package: what it gets outside, or else nothing,
 * which it can catch. Null is no Run: another file would be there for it.
 */
const MISSING='MODULE_NOT_FOUND MODULE_NOT_FOUND',LIB={'other/lib.js':'module.exports="first"','other/lib.json':'"second"'},NAMED='{"main":"../../other/lib"}';
const OUTER={'../node_modules/dep/package.json':'{}','../node_modules/dep/index.js':'module.exports="outer"'};
const SINGLE={'../node_modules/dep.js':'module.exports="single"'};
const byLink=(manifest:string,files:Record<string,string>={})=>({files:{...LIB,'other/dep.json':manifest,'node_modules/dep/own.js':'module.exports="own"',...files},links:{'node_modules/dep/package.json':'../../other/dep.json'}});
const INDEX={'node_modules/dep/index.js':'module.exports="index"'},named=(files:Record<string,string>={},links:Record<string,string>={})=>({files:{...LIB,'node_modules/dep/package.json':NAMED,...files},links});
const CHOICES:Array<[string,{files:Record<string,string>;links:Record<string,string>},string[],outside:string,inside:string|null]>=[
  ['none of the files that it names',named(),[],'first first',MISSING],
  ['the first one',named(),['other/lib.js'],'first first','first first'],
  ['only the one after that',named(),['other/lib.json'],'first first',null],
  ['the directory with both',named(),['other'],'first first','first first'],
  ['none, but the index',named(INDEX),[],'first first',null],
  ['none, nor the index, that is a link',named({},{'node_modules/dep/index.js':'../../other/lib.js'}),[],'first first',MISSING],
  // It goes further up only if the manifest names nothing.
  ['none, but another package further up',named(OUTER),[],'first first',MISSING],
  ['an index that is a link, and another package further up',{files:{...LIB,...OUTER,'node_modules/dep/own.js':''},links:{'node_modules/dep/index.js':'../../other/lib.js'}},[],'first first',null],
  ['no manifest, nor another file',byLink('{"main":"own.js"}'),[],'own own',MISSING],
  ['no manifest, and the file after what that names',byLink(NAMED),['other/lib.json'],'first first',MISSING],
  ['no manifest, but the index',byLink('{"main":"own.js"}',INDEX),[],'own own',null],
  ['no manifest, but another package further up',byLink('{"main":"own.js"}',OUTER),[],'own own',null],
  ['no manifest, that names nothing, and another package further up',byLink('{}',OUTER),[],'outer outer','outer outer'],
  ['a manifest that names nothing, and another package further up',byLink('{}',OUTER),['other'],'outer outer','outer outer'],
  ['a manifest that is a link',byLink('{"main":"own.js"}',{...INDEX,...OUTER}),['other'],'own own','own own'],
  // Without it the one further up can be what it names, for both or for one of them only.
  ['no manifest, but by itself the file that this names further up',byLink('{"main":"../../../node_modules/dep/index.js"}',OUTER),[],'outer outer','outer outer'],
  ['no manifest, but another file than this names further up',byLink('{"main":"../../../node_modules/dep/other.js"}',{...OUTER,'../node_modules/dep/other.js':'module.exports="other"'}),[],'other other',null],
  ['a manifest that names a file further up',byLink('{"main":"../../../node_modules/dep/index.js"}',OUTER),['other'],'outer outer','outer outer'],
  ['no manifest, but by its name alone the file that this names',byLink('{"main":"../../../node_modules/dep.js"}',{...OUTER,...SINGLE}),[],'single single',null],
  ['no manifest, but as a directory alone the file that this names',byLink('{"main":"../../../node_modules/dep/index.js"}',{...OUTER,...SINGLE}),[],'outer outer',null],
  ['no manifest, but what this names in one with exports',byLink('{"main":"../../../node_modules/dep/index.js"}',{...OUTER,'../node_modules/dep/package.json':'{"exports":"./index.js"}'}),[],'outer outer',null],
  ['no manifest, but a link for the index to the file that this names',{files:{...byLink('{"main":"../../other/lib.js"}').files},links:{...byLink('').links,'node_modules/dep/index.js':'../../other/lib.js'}},['other/lib.js'],'first first','first first'],
  ['only data that it names, of a package',{files:{...LIB,'other/package.json':'{"type":"module"}','node_modules/dep/package.json':'{"main":"../../other/lib.json"}'},links:{}},['other/lib.json'],'second second','second second'],
  ['no manifest with exports, nor another file',byLink('{"exports":"./own.js"}'),[],'own ERR_PACKAGE_PATH_NOT_EXPORTED',MISSING],
  ['no manifest with exports, but the index',byLink('{"exports":"./own.js"}',INDEX),[],'own ERR_PACKAGE_PATH_NOT_EXPORTED',null],
  ['no manifest with exports, but a file of the name',byLink('{"exports":"./own.js"}',{'node_modules/dep.js':'module.exports="single"'}),['node_modules/dep.js'],'own ERR_PACKAGE_PATH_NOT_EXPORTED',null],
  ['what cannot be told',{files:{...INDEX,'node_modules/dep/package.json':'{"main":"/dev/none/lib"}'},links:{}},[],'index index',null],
];
type Layout={files:Record<string,string>;links:Record<string,string>};
const choice=async({files,links}:Layout,places:string[])=>{
  const {at,env}=await directory({links,files:{'cli/package.json':'{"optionalDependencies":{"dep":"1"}}',
    'cli/index.js':'const get=name=>{try{return require(name)}catch(error){return error.code}};console.log(process.argv.slice(2).map(get).join(" ")||"unused")',...files}});
  return {at,env,plan:(...args:string[])=>readOnlyRun('node',[at('tool/cli'),...args],env,{work:at('work'),runDir:at('run'),attached:places.map(path=>({path:at('tool',path),source:at('tool',path)}))})};
};
it.each(CHOICES)('given for a dependency %s, starts unless Node would take another file',async(...each)=>{
  const {plan}=await choice(each[1],each[2]);
  if(each[4]===null)expect(plan).toThrow(/outside itself/);else expect(plan).not.toThrow();
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(CHOICES)('given for a dependency %s, gets what it gets outside or nothing',async(...each)=>{
  const [,layout,places,outside,inside]=each,{at,env,plan}=await choice(layout,places),both=['dep','dep/'];
  expect(saidIn(at('work'),process.execPath,[at('tool/cli'),...both],env)).toBe(outside);
  if(inside===null)return;
  for(const [args,expected] of [[[],'unused'],[both,inside]] as const){const {args:made,env}=plan(...args);expect(saidIn(at('work'),process.env.RAINVER_HOST_BWRAP!,made,env)).toBe(expected);}
});
/**
 * The kind of script that Node runs for `dep` and for `dep/`, each in a process of its
 * own: a script says it once, when it is loaded, and is then done. `undefined` is a
 * module, `function` is CommonJS. Both are the same in the namespace, or there is none.
 */
const SAYS='process.stdout.write(typeof require);process.exit()',MODULE='undefined',COMMON='function',NONE='MODULE_NOT_FOUND';
const PACKAGE={'other/package.json':'{"type":"module"}','other/own.js':SAYS},OWN='{"main":"own.js","type":"module"}';
/** Further up `dep` has a link for its index, to the script of the nearest one. */
const upperLink=({manifest=OWN,files={},links={}}:Partial<Layout>&{manifest?:string}={}):Layout=>{
  const near=byLink(manifest,{'node_modules/dep/own.js':SAYS,'../node_modules/dep/package.json':'{}',...files});
  return {files:near.files,links:{...near.links,'../node_modules/dep/index.js':'../../tool/node_modules/dep/own.js',...links}};
};
const NEAR={'node_modules/dep/index.js':'own.js'},BESIDE={...NEAR,'node_modules/dep.js':'dep/own.js'};
const names=(main:string,files:Record<string,string>={},links:Record<string,string>={}):Layout=>({files:{...PACKAGE,'node_modules/dep/package.json':JSON.stringify({main}),...files},links});
const KINDS:Array<[string,Layout,string[],kinds:[string,string],starts:boolean]>=[
  ['no manifest, but the index',byLink('{"type":"module"}',{'node_modules/dep/index.js':SAYS}),[],[MODULE,MODULE],false],
  // By whatever way Node comes to the script: what counts is the manifest that this belongs to.
  ['no manifest, but a link further up to the script',upperLink(),[],[MODULE,MODULE],false],
  ['the manifest, and a link further up to the script',upperLink(),['other'],[MODULE,MODULE],true],
  ['no manifest, but links to the script from the index and further up',upperLink({links:NEAR}),[],[MODULE,MODULE],false],
  ['the manifest, and links to the script from the index and further up',upperLink({links:NEAR}),['other'],[MODULE,MODULE],true],
  ['no manifest, but a file of the name that is a link to the script',upperLink({links:BESIDE}),[],[MODULE,MODULE],false],
  ['the manifest, and a file of the name that is a link to the script',upperLink({links:BESIDE}),['other'],[MODULE,MODULE],true],
  // `dep` is a file that stays what it is: only `dep/` would be another kind.
  ['no manifest, but a file of the name, and a link further up to the script',upperLink({files:{'node_modules/dep.js':SAYS}}),[],[COMMON,MODULE],false],
  ['the manifest, and a file of the name, and a link further up to the script',upperLink({files:{'node_modules/dep.js':SAYS}}),['other'],[COMMON,MODULE],true],
  ['no manifest, that does not say the kind, but a link further up to the script',upperLink({manifest:'{"main":"own.js"}'}),[],[COMMON,COMMON],true],
  ['no manifest, that says more of the script, but a link further up to that',upperLink({manifest:'{"main":"own.js","imports":{"#x":"./x.js"}}'}),[],[COMMON,COMMON],false],
  ['only the script that it names, of a package',names('../../other/own.js'),['other/own.js'],[MODULE,MODULE],false],
  ['the package of the script that it names',names('../../other/own.js'),['other'],[MODULE,MODULE],true],
  ['only a script that it names, of a package, with its kind in its name',names('../../other/own.cjs',{'other/own.cjs':SAYS}),['other/own.cjs'],[COMMON,COMMON],true],
  ['no manifest for the directory of the script',names('dist/own.js',{'node_modules/dep/dist/own.js':SAYS},{'node_modules/dep/dist/package.json':'../../../other/package.json'}),[],[MODULE,MODULE],false],
  ['only a file of the name, that is a link to the script of a package',{files:PACKAGE,links:{'node_modules/dep.js':'../other/own.js'}},[],[MODULE,NONE],false],
  ['a file of the name, that is a link to the script of a package, and that',{files:PACKAGE,links:{'node_modules/dep.js':'../other/own.js'}},['other'],[MODULE,NONE],true],
];
it.each(KINDS)('given for a dependency %s, starts unless Node would take a script for another kind',async(_,layout,places,__,starts)=>{
  const {plan}=await choice(layout,places);
  if(starts)expect(plan).not.toThrow();else expect(plan).toThrow(/outside itself/);
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(KINDS)('given for a dependency %s, runs each script as the kind that it is outside',async(_,layout,places,kinds,starts)=>{
  const {at,env,plan}=await choice(layout,places),each=['dep','dep/'];
  expect(each.map(name=>saidIn(at('work'),process.execPath,[at('tool/cli'),name],env))).toEqual(kinds);
  if(starts)expect(each.map(name=>{const {args,env}=plan(name);return saidIn(at('work'),process.env.RAINVER_HOST_BWRAP!,args,env);})).toEqual(kinds);
});
/** What starts `tool/entry/own.js`, which its first line has run by Node too. */
const STARTS:Array<[string,(at:(...path:string[])=>string)=>string[]]>=[
  ['given to Node',at=>['node',at('tool/entry/own.js')]],
  ['given to Node without the end of its name',at=>['node',at('tool/entry/own')]],
  ['by its first line',at=>[at('tool/entry/own.js')]],
  ['found in PATH by a link',()=>['own']],
];
const entry=async(manifest:string)=>{
  const {at,env}=await directory({files:{'other/dep.json':manifest,'entry/own.js':'#!/usr/bin/env node\nconsole.log(typeof require)\n'},links:{'entry/package.json':'../other/dep.json','bin/own':'../entry/own.js'}});
  await chmod(at('tool/entry/own.js'),0o755);
  return {at,env:{...env,PATH:`${at('tool/bin')}:${env.PATH}`}};
};
const ENTRIES=STARTS.flatMap(([how,argv])=>([
  ['without its manifest',OWN,[],MODULE,false],['with its manifest',OWN,['other'],MODULE,true],
  ['without a manifest that does not say its kind','{"main":"own.js"}',[],COMMON,true],
] as Array<[string,string,string[],string,boolean]>).map(each=>[how,...each,argv] as const));
it.each(ENTRIES)('starts a script %s, %s, unless Node would take it for another kind',async(_,__,manifest,places,kind,starts,argv)=>{
  const {at,env}=await entry(manifest),[command,...args]=argv(at) as [string,...string[]];
  const plan=()=>readOnlyRun(command,args,env,{work:at('work'),runDir:at('run'),attached:places.map(path=>({path:at('tool',path),source:at('tool',path)}))});
  // Nothing outside its package is there for it.
  expect(launchRoots(command,args,env).filter(({path,link,empty,needed})=>link===undefined&&!empty&&!needed&&path.startsWith(root)&&!`${path}/`.startsWith(`${at('tool/entry')}/`))).toEqual([]);
  if(!starts){expect(plan).toThrow(/outside itself/);return;}
  const {args:made,env:inside}=plan();
  if(process.env.PERSONAL_READONLY_OS !== '1')return;
  expect([saidIn(at('work'),command==='node'?process.execPath:command,args,env),saidIn(at('work'),process.env.RAINVER_HOST_BWRAP!,made,inside)]).toEqual([kind,kind]);
});
/**
 * How Node ends with data and with what is no real addon, by a manifest that is a link to
 * outside the package. As the entry it asks that first, and its loader of modules takes no
 * data, and an addon only by some versions and options; for code it does not ask.
 */
const NO_DATA='1 ERR_IMPORT_ATTRIBUTE_MISSING',NO_MODULE=expect.stringMatching(/^1 ERR_(?:UNKNOWN_FILE_EXTENSION|DLOPEN_FAILED)$/) as string,NO_ADDON='1 ERR_DLOPEN_FAILED',NO_MANIFEST='1 ERR_INVALID_PACKAGE_CONFIG',NOT_THERE='1 MODULE_NOT_FOUND';
const DATA={'entry/data.json':'{"key":"value"}','entry/addon.node':'none such'};
const says=(manifest:Record<string,unknown>)=>JSON.stringify({main:'data.json',...manifest});
/** `without` is how it ends in the namespace that does not have the manifest, null for none; with that it always ends as outside. */
const LOADS:Array<[string,given:string,manifest:string,outside:string,without:string|null,Record<string,string>?]>=[
  ...['entry/data.json','entry/data'].flatMap(given=>([
    ['data of a module',given,says({type:'module'}),NO_DATA,null],
    ['data of a CommonJS package',given,says({type:'commonjs'}),'0 ','0 '],
    ['data of a package without a type',given,says({}),'0 ','0 '],
    ['data of a package that says more, but of scripts',given,says({imports:{'#x':'./x.js'},exports:'./x.js'}),'0 ','0 '],
    ['data of a module that says more',given,says({type:'module',exports:'./x.js'}),NO_DATA,null],
    ['data by a manifest that Node refuses',given,'{',NO_MANIFEST,null],
  ] as Array<[string,string,string,string,string|null]>)),
  ['an addon of a module','entry/addon.node',says({type:'module'}),NO_MODULE,null],
  ['an addon of a CommonJS package','entry/addon.node',says({type:'commonjs'}),NO_ADDON,NO_ADDON],
  // Without its manifest Node finds nothing in the directory, or its index.
  ['a directory that names data, of a module','entry',says({type:'module'}),NO_DATA,NOT_THERE],
  ['a directory that names data','entry',says({}),'0 ',NOT_THERE],
  ['a directory with data for its index, of a module','entry','{"type":"module"}',NO_DATA,null,{'entry/index.json':'{}'}],
  ['a directory with data for its index','entry','{"type":"commonjs"}','0 ','0 ',{'entry/index.json':'{}'}],
];
const loaded=async(manifest:string,files:Record<string,string>={})=>{
  const {at,env}=await directory({files:{...DATA,'other/dep.json':manifest,...files},links:{'entry/package.json':'../other/dep.json'}});
  return {at,env,plan:(args:string[],places:string[])=>readOnlyRun('node',args,env,{work:at('work'),runDir:at('run'),attached:places.map(path=>({path:at('tool',path),source:at('tool',path)}))})};
};
it.each(LOADS)('starts Node with %s (%s), unless it would load that in another way',async(_,given,manifest,__,without,files)=>{
  const {at,env,plan}=await loaded(manifest,files),args=[at('tool',given)];
  expect(launchRoots('node',args,env).flatMap(({path,link,empty,needed})=>link===undefined&&!empty&&!needed&&path.startsWith(at('tool/other'))?[path]:[])).toEqual([]);
  if(without===null)expect(()=>plan(args,[])).toThrow(/outside itself/);else expect(()=>plan(args,[])).not.toThrow();
  expect(()=>plan(args,['other'])).not.toThrow();
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(LOADS)('ends with %s (%s) as outside',async(_,given,manifest,outside,without,files)=>{
  const {at,env,plan}=await loaded(manifest,files),args=[at('tool',given)];
  const inside=(places:string[])=>{const made=plan(args,places);return endIn(at('work'),process.env.RAINVER_HOST_BWRAP!,made.args,made.env);};
  const native=endIn(at('work'),process.execPath,args,env);
  expect(native).toEqual(outside);
  expect(inside(['other'])).toBe(native);
  if(without!==null)expect(inside([])).toBe(without);
});
/** The same files, that a dependency names: `entry` is given for that, with its manifest or not. */
const ASKED=(['module','commonjs',undefined] as const).flatMap(type=>[['data.json','value'],['addon.node','ERR_DLOPEN_FAILED']].map(([main,got])=>[main!,type,got!] as const));
const asks=async(main:string,type:string|undefined)=>{
  const made=await loaded(says({type}),{'cli/package.json':'{"dependencies":{"dep":"1"}}','node_modules/dep/package.json':JSON.stringify({main:`../../entry/${main}`}),
    'cli/index.js':'const get=name=>{try{return require(name).key}catch(error){return error.code}};console.log(process.argv.slice(2).map(get).join(" "))'});
  return {...made,args:[made.at('tool/cli'),'dep','dep/']};
};
it.each(ASKED)('starts with %s for a dependency, whatever its manifest says (%s)',async(main,type)=>{
  const {plan,args}=await asks(main,type);
  for(const places of [['entry'],['entry','other']])expect(()=>plan(args,places)).not.toThrow();
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(ASKED)('gets %s for a dependency, whatever its manifest says (%s)',async(main,type,got)=>{
  const {at,env,plan,args}=await asks(main,type),inside=(places:string[])=>{const made=plan(args,places);return endIn(at('work'),process.env.RAINVER_HOST_BWRAP!,made.args,made.env);};
  expect([endIn(at('work'),process.execPath,args,env),inside(['entry']),inside(['entry','other'])]).toEqual(Array(3).fill(`0 ${got} ${got}`));
});
/**
 * How Node runs a script by its name, with the manifest that is a link to outside, and
 * without: a name that is only an ending is none for its loader of modules. The Host does
 * not know if code has `require` or `import` for a dependency, and starts only if both are the same.
 */
const CYCLE='1 ERR_REQUIRE_CYCLE_MODULE';
const NAMES:Array<[by:'entry'|'require'|'import',file:string,type:string,outside:string,lacking:string,starts:boolean]>=[
  ['entry','.cjs','module','0 function','0 function',true],['entry','.cjs','commonjs','0 function','0 function',true],
  ['entry','a.cjs','module','0 function','0 function',true],['entry','a.mjs','module','0 undefined','0 undefined',true],
  ['entry','.mjs','module','0 undefined',CYCLE,false],['entry','.js','module','0 undefined','0 function',false],['entry','.json','module','0 undefined','0 function',false],
  ['require','.cjs','module','0 function','0 function',false],['import','.cjs','module','0 undefined','0 function',false],
  ['require','a.cjs','module','0 function','0 function',true],['import','a.cjs','module','0 function','0 function',true],
  ['require','.mjs','module','0 undefined','0 undefined',false],['import','.mjs','module','0 undefined',CYCLE,false],
];
const byName=async(by:string,file:string,type:string)=>{
  const made=await loaded(JSON.stringify({type}),{[`entry/${file}`]:'console.log(typeof require)','cli/package.json':'{"dependencies":{"dep":"1"}}',
    'node_modules/dep/package.json':JSON.stringify({main:`../../entry/${file}`}),'cli/index.js':'process.argv[2]==="import"?import("dep"):require("dep")'});
  return {...made,args:by==='entry'?[made.at('tool/entry',file)]:[made.at('tool/cli'),by],places:by==='entry'?[]:['entry']};
};
it.each(NAMES)('for %s of a script %s (%s) starts unless its manifest can count',async(by,file,type,_,__,starts)=>{
  const {plan,args,places}=await byName(by,file,type);
  if(starts)expect(()=>plan(args,places)).not.toThrow();else expect(()=>plan(args,places)).toThrow(/outside itself/);
  expect(()=>plan(args,[...places,'other'])).not.toThrow();
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(NAMES)('for %s of a script %s (%s) runs it as outside',async(by,file,type,outside,lacking,starts)=>{
  const {at,env,plan,args,places}=await byName(by,file,type),native=()=>endIn(at('work'),process.execPath,args,env);
  const inside=(places:string[])=>{const made=plan(args,places);return endIn(at('work'),process.env.RAINVER_HOST_BWRAP!,made.args,made.env);};
  expect([native(),inside([...places,'other'])]).toEqual([outside,outside]);
  if(starts)expect(inside(places)).toBe(outside);
  // What a namespace without the manifest would give.
  await rm(at('tool/entry/package.json'));
  expect(native()).toBe(lacking);
});
/** A read-only Run of the daemon itself, with one attachment. */
const wholeRun=async(at:(...path:string[])=>string,argv:string[],library:string,path=process.env.PATH!)=>{
  const previous={PATH:process.env.PATH,HOME:process.env.HOME};
  const server=createServer((request,response)=>{request.resume();response.end('{}');});
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  try{
    Object.assign(process.env,{HOME:at('run/home'),PATH:path,RAINVER_HOST_CONFIG_DIR:at('daemon')});
    await saveConfig({host_id:'synthetic',token:'synthetic',server_url:`http://127.0.0.1:${(server.address() as {port:number}).port}`,trust:'trusted',workspaces:{fixture:at('work'),library}});
    const frames:HostDaemonFrame[]=[],logs:string[]=[];
    await handleLaunch({run_id:'attached',launch_id:'attached',workspace_location_id:'fixture',argv,isolation:{sandbox_mode:'read_only',egress_profile:'default'},
      workspace_access:[{workspace_location_id:'library',access_mode:'read'}]},frame=>frames.push(frame),line=>logs.push(line));
    const done=await vi.waitFor(()=>frames.find(frame=>frame.type==='complete')??expect.fail('not complete'),{timeout:10_000});
    return {done,log:logs.join('\n'),launched:frames.some(frame=>frame.type==='launched'),said:frames.flatMap(frame=>frame.type==='output'?[frame.chunk]:[]).join(''),
      failed:frames.flatMap(frame=>frame.type==='stderr'?[frame.chunk]:[]).join('')};
  }finally{Object.assign(process.env,previous);await new Promise<void>(done=>server.close(()=>done()));}
};
const expectRun=({done,log,launched,said}:Awaited<ReturnType<typeof wholeRun>>,output:string|null)=>{
  expect(done,log).toMatchObject({exit_code:output===null?1:0});
  if(output===null)expect(log).toContain('outside itself');
  expect({launched,said}).toEqual({launched:output!==null,said:output??''});
};
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each([['by its own path','tool/other',true],['by a link to it only','alias',false]] as const)('starts a read-only Run with an attachment registered %s, if a dependency then gets its file',async(_,registered,starts)=>{
  const {at}=await attached(ATTACHED[0]!);
  expectRun(await wholeRun(at,['node',at('tool/cli')],at(registered)),starts?'outside outside\n':null);
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1').each(STARTS)('runs a script %s in a read-only Run only as the kind that it is outside',async(_,argv)=>{
  const {at,env}=await entry(OWN);
  expectRun(await wholeRun(at,argv(at),at('tool/deep'),env.PATH),null);
  expectRun(await wholeRun(at,argv(at),at('tool/other'),env.PATH),`${MODULE}\n`);
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('ends a read-only Run with data for its entry as outside, or does not start it',async()=>{
  const {at}=await loaded(says({type:'module'})),argv=['node',at('tool/entry/data.json')];
  expectRun(await wholeRun(at,argv,at('tool/deep')),null);
  const {done,launched,failed}=await wholeRun(at,argv,at('tool/other'));
  expect({launched,...done}).toMatchObject({launched:true,exit_code:1});
  expect(failed).toContain('ERR_IMPORT_ATTRIBUTE_MISSING');
  await writeFile(at('tool/other/dep.json'),says({type:'commonjs'}));
  expectRun(await wholeRun(at,argv,at('tool/deep')),'');
});
it('takes the root of the file system for no installation directory',()=>{
  expect(readOnlyRootGuard({HOME:'/synthetic/home'})('/')).toBe(false);
});
it('is done with a dependency that as text leads to itself, which Node never is',async()=>{
  const {at,env}=await lookalikes();
  await symlink('../../mid/../itself',at('app/node_modules/itself'));
  await mkdir(at('real/itself'));await writeFile(at('real/itself/package.json'),'{}');await symlink('mid/../itself',at('itself'));
  await writeFile(at('app/package.json'),JSON.stringify({dependencies:{itself:'1',inner:'1'}}));
  expect(executableRoots(at('app/main'),env()).map(({path})=>path)).toEqual(expect.arrayContaining([at('app'),at('release/dep')]));
});
it.runIf(process.env.PERSONAL_READONLY_OS === '1')('gives a Run its own directories where a link on the way to its program leads',async()=>{
  const {at}=await lookalikes(),home=at('homes/owner');
  for(const path of ['real/owner/.local/bin','real/owner/work','real/owner/run/home','real/owner/.ssh'])await mkdir(at(path),{recursive:true});
  await symlink('real',at('homes'));await writeFile(at('real/owner/.ssh/id_fake'),'NEIGHBOUR_SECRET');
  await symlink('../../../release/tool',at('real/owner/.local/bin/tool'));
  const plan=readOnlyRun('tool',[],{HOME:home,PATH:`${home}/.local/bin:${process.env.PATH!}`},{work:join(home,'work'),runDir:join(home,'run')});
  const inside=(script:string)=>execFileSync(process.env.RAINVER_HOST_BWRAP!,[...plan.args.slice(0,plan.args.indexOf('--')),'--','/bin/sh','-c',script],{env:plan.env,encoding:'utf8',stdio:['ignore','pipe','pipe','pipe']});
  expect(inside(`tool; pwd -P; echo kept > "$HOME/file"; ls -A ${home} ${at('real/owner')}; ls -A ${home}/.ssh 2>/dev/null; true`)).toBe(
    ['real/release',at('real/owner/work'),`${home}:`,'.local','run','work','',`${at('real/owner')}:`,'.local','run','work',''].join('\n'));
  expect(await readFile(at('real/owner/run/home/file'),'utf8')).toBe('kept\n');
});

it('narrows executable aliases and refuses dependency directories aliasing either login HOME',async()=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'readonly-roots-unit-')));
  const home=join(root,'home'),other=join(root,'other');
  await mkdir(home);await mkdir(other);await writeFile(join(home,'package.json'),'{}');
  const tool=join(home,'tool');await writeFile(tool,'#!/bin/sh\necho RUN');
  const previous=process.env.HOME;
  try {
    process.env.HOME=home;
    const roots=executableRoots(tool,{HOME:other}).map(({path})=>path);
    expect(roots).toContain(tool);expect(roots).not.toContain(home);expect(roots).not.toContain(root);
    const pkg=join(other,'node_modules/tool');await mkdir(join(pkg,'bin'),{recursive:true});
    await writeFile(join(pkg,'package.json'),JSON.stringify({dependencies:{'login-alias':'1','home-parent':'1'}}));
    await writeFile(join(pkg,'bin/tool'),'#!/bin/sh\necho RUN');
    // Also of one without a manifest Node can load a file.
    for(const [name,target] of [['home-parent',root],['login-alias',home]] as const){
      expect(executableRoots(join(pkg,'bin/tool'),{HOME:other}).map(({path})=>path)).toContain(pkg);
      await symlink(target,join(other,'node_modules',name));
      expect(()=>executableRoots(join(pkg,'bin/tool'),{HOME:other})).toThrow(/expose a login HOME/);
      await rm(join(other,'node_modules',name));
    }
  }finally{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;}
});

it.runIf(process.env.PERSONAL_READONLY_OS === '1')('refuses a whole-HOME CA directory before personal read spawn',async()=>{
  root=await mkdtemp(join(tmpdir(),'readonly-ca-home-'));
  const home=join(root,'home'),workspace=join(root,'workspace');await mkdir(home);await mkdir(workspace);
  const previousHome=process.env.HOME,previousCA=process.env.SSL_CERT_DIR;
  try {
    process.env.HOME=home;process.env.SSL_CERT_DIR=home;process.env.RAINVER_HOST_CONFIG_DIR=join(root,'daemon');
    await saveConfig({host_id:'synthetic',token:'synthetic',server_url:'http://127.0.0.1:1',trust:'trusted',workspaces:{fixture:workspace}});
    const frames:HostDaemonFrame[]=[];
    await handleLaunch({run_id:'whole-home-ca',launch_id:'whole-home-ca',workspace_location_id:'fixture',argv:['/bin/sh','-c','echo RUN'],isolation:{sandbox_mode:'read_only',egress_profile:'default'}},f=>frames.push(f),()=>{});
    expect(frames.find(f=>f.type==='complete')).toMatchObject({exit_code:1});
    expect(frames.some(f=>f.type==='launched')).toBe(false);
    expect(JSON.stringify(frames)).not.toContain(home);
  }finally{
    if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome;
    if(previousCA===undefined)delete process.env.SSL_CERT_DIR;else process.env.SSL_CERT_DIR=previousCA;
  }
});
