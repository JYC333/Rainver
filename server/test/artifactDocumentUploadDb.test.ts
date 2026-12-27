import { randomUUID } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { PROJECT_DOCUMENT_MIME } from '@rainver/protocol';
import { registerProjectDocumentFiles } from '../src/modules/artifacts/documentFiles.js';
import { artifactsModule } from '../src/modules/artifacts/index.js';
import { __setArtifactIdentityForTests } from '../src/modules/artifacts/routes.js';
import { fileUseSites } from '../src/modules/files/useSites.js';
import { registerSourceItemFiles } from '../src/modules/sources/originalFiles.js';
import { createFileWorld, pdf } from './support/fileWorld.js';
import { useTestDatabase } from './support/testDatabase.js';

const db = useTestDatabase(import.meta.filename);
beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterEach(() => __setArtifactIdentityForTests(null));
afterAll(() => fileUseSites.__resetForTests());

const docx = Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'),
  'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'),
}));

it('stores exact originals and checks Project and Artifact permissions', async () => {
  const world = await createFileWorld(db, { modules: [artifactsModule] });
  const { app, project, space, owner, member: viewer } = world, otherProject = randomUUID();
  const as = (userId: string) => { world.as(userId); __setArtifactIdentityForTests({ spaceId: space, userId }); };
  await db.pool.query(
    "INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())",
    [randomUUID(), space, project, viewer],
  );
  await db.pool.query(
    "INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())",
    [otherProject, space, owner],
  );
  as(owner);
  const target = { kind: 'project_document', project_id: project } as const, cv = pdf('cv');
  const list = () => app.inject({ url: `/api/v1/artifacts?project_id=${project}&documents_only=true` });
  const download = (id: string, scope?: string) => app.inject({
    url: `/api/v1/artifacts/${id}/export${scope ? `?project_id=${scope}` : ''}`,
  });
  try {
    const ids: string[] = [];
    for (const [name, bytes, mime] of [
      ['申请简历.pdf', cv, PROJECT_DOCUMENT_MIME.pdf],
      ['Reference.docx', docx, PROJECT_DOCUMENT_MIME.docx],
    ] as const) {
      const { use: { id } } = await world.add(bytes, { name, target });
      ids.push(id);
      const row = (await db.pool.query('SELECT title,visibility,content,mime_type FROM artifacts WHERE id=$1 AND project_id=$2', [id, project])).rows[0];
      expect(row).toEqual({ title: name, visibility: 'private', content: null, mime_type: mime });
      const exported = await download(id, project);
      expect(exported.statusCode).toBe(200);
      expect(exported.rawPayload).toEqual(bytes);
      expect(exported.headers['content-type']).toBe(mime);
      expect(exported.headers['content-disposition']).toContain(encodeURIComponent(name));
      expect((await download(id, otherProject)).statusCode).toBe(404);
    }
    expect((await list()).json().items.map((item: { id: string }) => item.id).sort()).toEqual([...ids].sort());

    as(viewer);
    expect((await world.act('file.upload.begin', { file_name: 'CV.pdf', byte_size: 10, target })).status).toBe(404);
    expect((await list()).json().items).toEqual([]);
    expect((await download(ids[0]!)).statusCode).toBe(404);

    // A Project viewer may read an explicitly shared Artifact at its granted level.
    await db.pool.query("UPDATE artifacts SET visibility='space_shared', access_level='summary' WHERE id=$1", [ids[0]]);
    const detail = await app.inject({ url: `/api/v1/artifacts/${ids[0]}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ exportable: false });
    expect((await download(ids[0]!)).statusCode).toBe(404);
    expect((await list()).json().items).toMatchObject([{ id: ids[0], exportable: false }]);
    expect((await download(ids[0]!, project)).statusCode).toBe(404);
    await db.pool.query("UPDATE artifacts SET access_level='full' WHERE id=$1", [ids[0]]);
    expect((await download(ids[0]!, project)).rawPayload).toEqual(cv);
    await db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, viewer]);
    expect((await list()).json().items).toEqual([]);
    expect((await download(ids[0]!)).statusCode).toBe(404);
  } finally {
    await world.close();
  }
});
