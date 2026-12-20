import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { migrate } from '../src/db/migrator.js'
import { resolveNoteReferences } from '../src/modules/agents/scopedNoteIndex.js'
import { seedSpaceOwnerProject } from './support/domainSeeds.js'
import { useTestDatabase } from './support/testDatabase.js'

const db = useTestDatabase(import.meta.filename, { empty: true })

it('preserves exact per-Run proofs and refusals during offline compaction', async ctx => {
  if (!db.available) return ctx.skip()
  const dir = resolve(import.meta.dirname, '../migrations')
  const prefix = mkdtempSync(join(tmpdir(), 'rainver-note-receipts-'))
  try {
    for (const file of readdirSync(dir)) {
      if (/^\d{4}_.*\.sql$/.test(file) && file < '0025') copyFileSync(join(dir,file), join(prefix,file))
    }
    await migrate(db.pool,prefix)
  } finally {
    rmSync(prefix,{recursive:true,force:true})
  }
  const space = randomUUID(), owner = randomUUID(), session = randomUUID()
  await seedSpaceOwnerProject(db.pool,{space,owner,project:randomUUID()})
  const proof = { authority:{reader:'generation1'}, privateReaders:[], sources:{} }
  const other = { ...proof, privateReaders:['other'] }
  const deps = { a:{first:proof, second:proof}, b:{first:proof, third:null}, c:{first:other,second:proof}, d:{} }
  const meta = { scoped_note_dependencies:deps, unrelated:{preserve:true} }
  await db.pool.query(`INSERT INTO sessions(id,space_id,user_id,status,metadata_json,created_at,updated_at)
    VALUES ($1,$2,$3,'active',$4,now(),now())`,[session,space,owner,meta])
  expect((await migrate(db.pool,dir)).applied[0]).toBe('0025')
  expect((await migrate(db.pool,dir)).applied).toEqual([])
  const saved = (await db.pool.query('SELECT metadata_json FROM sessions WHERE id=$1',[session])).rows[0]!.metadata_json
  expect(saved.unrelated).toEqual(meta.unrelated)
  expect(saved.scoped_note_index.proofs).toHaveLength(3)
  expect(saved.scoped_note_index.entries).toHaveLength(4)
  for (const [id, expected] of Object.entries(deps)) {
    const items = resolveNoteReferences(saved.scoped_note_index,[saved.scoped_note_dependencies[id]])!
    expect(Object.fromEntries(items.map(({receipt,proof})=>[receipt,proof]))).toEqual(expected)
  }
  expect(resolveNoteReferences(saved.scoped_note_index,[[[0,4]]])).toBeNull()
  expect(resolveNoteReferences(null,[[[0,0]]])).toBeNull()
})
