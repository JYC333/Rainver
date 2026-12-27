// Rainver's optional conversation checks, run from a disposable candidate or
// post-merge mirror. The Host supplies a scratch HOME and may use an older Node.
// `affected <base>` is for a person's or an agent's own checkout: it covers what
// changed since that commit, committed or not.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { changesSince, readRecords, recordsIn, testsOfChange } from './vitest/executedTests.mjs'
import { workerBudget } from './vitest/workerBudget.mjs'

const root = process.cwd()
const home = userInfo().homedir
const nodeVersion = readFileSync('.nvmrc', 'utf8').trim()
const pnpmVersion = JSON.parse(readFileSync('package.json', 'utf8')).packageManager
if (!/^\d+\.\d+\.\d+$/.test(nodeVersion) || !/^pnpm@\d+\.\d+\.\d+$/.test(pnpmVersion)) throw new Error('Expected pinned Node and pnpm versions')
const node = process.versions.node === nodeVersion ? process.execPath : join(home, '.nvm/versions/node', 'v'+nodeVersion, 'bin/node')
const corepack = join(home, '.cache/node/corepack')
const env = {
  HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG,
  PATH: dirname(node)+':'+process.env.PATH, COREPACK_HOME: corepack,
  PLAYWRIGHT_BROWSERS_PATH: join(home,'.cache/ms-playwright'), REQUIRE_TEST_POSTGRES: 'true',
}
const libraries = ['protocol', 'outbound-guard', 'folder-read', 'reader-document', 'agent-cli'].map(name=>'packages/'+name)
const suites = [...libraries, 'packages/host-daemon', 'apps/web', 'server']

// Keep successful output below the Host's command limit, with a bounded failure tail.
// In one's own checkout the output is shown as it comes.
function run(pkg, file, args) {
  const result = spawnSync(node,[file,...args],{cwd:resolve(root,pkg),env,encoding:'utf8',maxBuffer:16*1024*1024,stdio:own?'inherit':'pipe'})
  if (result.error) throw result.error
  if (own && result.status !== 0) process.exit(result.status || 1)
  if (result.status !== 0) {
    const output = result.stdout+'\n'+result.stderr
    // The names of failed tests come before a tail that may hold only one long message.
    const failed = [...new Set(output.split('\n').filter(line=>/\bFAIL\b/.test(line)))].slice(0,40)
    console.error(pkg, args.slice(0,3), failed.join('\n'), '\n', output.slice(-9000))
    process.exit(result.status || 1)
  }
  console.log(pkg, args[0], 'passed')
}
// Server runs record what each test file ran, and later merges choose from it.
const records = recordsIn(home)
env.TEST_EXECUTION_RECORD = records
const phase = process.argv[2]
const own = phase === 'affected' && Boolean(process.argv[3])
// Beside a person's other work a check takes few workers; in one's own checkout each suite decides.
const tests = (pkg,...args)=>run(pkg,'node_modules/vitest/vitest.mjs',['run',...(own?[]:['--maxWorkers='+workerBudget({workerMb:800,cap:3,argv:[]})]),...args])
const libraryBuilds = ()=>{ for (const pkg of libraries) run(pkg,'node_modules/typescript/bin/tsc',['-p','tsconfig.build.json']) }
const shard = phase === 'imports' || own ? undefined : process.argv[3]
if (shard && (!['server','web'].includes(phase) || !/^[1-9]\d*\/[1-9]\d*$/.test(shard))) throw new Error('Expected web or server and a shard such as 1/4')
const partition = shard ? ['--shard='+shard] : []
// Like affected selection, compare a prepared candidate to its first parent.
// CI and multi-commit batches can supply the target before the whole change.
const base = own ? execFileSync('git',['merge-base',process.argv[3],'HEAD'],{encoding:'utf8'}).trim() : 'HEAD~1'
env.IMPORT_RING_BASE = phase === 'imports' ? process.argv[3] || base : base
switch (phase) {
  case 'imports':
    delete env.TEST_EXECUTION_RECORD
    tests('server','test/importRing.test.ts')
    break
  case 'prepare': {
    const bin = join(corepack,'v1/pnpm',pnpmVersion.slice(5),'bin')
    const cli = ['pnpm.mjs','pnpm.cjs'].map(f=>join(bin,f)).find(f=>existsSync(f))
    if (!cli) throw new Error('Populate the Corepack cache for '+pnpmVersion+' before verifying')
    run('.',cli,['install','--frozen-lockfile','--offline','--store-dir',join(home,'.local/share/pnpm/store'),'--cache-dir',join(home,'.cache/pnpm')])
    libraryBuilds()
    break
  }
  case 'affected': {
    const full = own ? 'Run the full suites.' : 'Select full checks.'
    // The candidate's first parent is the target before the entire replay.
    const changed = changesSince({root,base,worktree:own}).map(({path})=>path)
    const touched = suites.filter(pkg=>changed.some(path=>path.startsWith(pkg+'/')))
    if (changed.some(path=>!suites.some(pkg=>path.startsWith(pkg+'/'))&&!path.endsWith('.md'))) throw new Error('Shared inputs changed. '+full)
    // Server tests also read documentation and other packages, so every change is looked up.
    const server = await testsOfChange({root,base,worktree:own,records:readRecords(records)})
    if (server.everything && touched.some(pkg=>pkg!=='apps/web')) throw new Error('Server tests cannot be chosen: '+server.everything+'. '+full)
    // Graph changes must be checked even with stale or incomplete file-read records.
    if (!server.tests.includes('server/test/importRing.test.ts')) server.tests.push('server/test/importRing.test.ts')
    if (own) libraryBuilds() // `prepare` has done so in a candidate.
    for (const pkg of touched) if (pkg!=='server') tests(pkg,'--changed',base,'--passWithNoTests')
    if (server.webBuild) run('apps/web','node_modules/vite/bin/vite.js',['build'])
    // A replayed change may still be refused, so its runs only add to the records.
    env.TEST_EXECUTION_RECORD_ADD = 'true'
    console.log('server', server.tests.length, 'test files chosen')
    // The older they are, the more a choice can miss.
    if (own && existsSync(records)) console.log('oldest record:', new Date(Math.min(...readdirSync(records).map(name=>statSync(join(records,name)).mtimeMs))).toLocaleString('sv'))
    tests('server','--project','!load',...server.tests.map(path=>path.slice('server/'.length)))
    break
  }
  case 'packages':
    for (const pkg of suites.filter(p=>p.startsWith('packages/'))) tests(pkg)
    break
  case 'build':
    run('server','node_modules/typescript/bin/tsc',['-p','tsconfig.typecheck.json'])
    run('apps/web','node_modules/typescript/bin/tsc',['--noEmit'])
    run('apps/web','node_modules/vite/bin/vite.js',['build'])
    break
  case 'web': tests('apps/web',...partition); break
  case 'server': tests('server','--project','!load',...partition); break
  case 'load': tests('server','--project','load'); break
  default: throw new Error('Choose prepare, imports, affected, packages, build, web, server or load')
}
