import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { afterEach, expect, it } from 'vitest';
import { PROJECT_DOCUMENT_MIME } from '@rainver/protocol';
import { loadConfig } from '../src/config.js';
import { artifactsModule } from '../src/modules/artifacts/index.js';
import { __setArtifactIdentityForTests } from '../src/modules/artifacts/routes.js';
import { seedSpaceMember, seedSpaceOwnerProject } from './support/domainSeeds.js';
import { buildModuleServer } from './support/moduleServer.js';
import { useTestDatabase } from './support/testDatabase.js';

const db = useTestDatabase(import.meta.filename);
afterEach(() => __setArtifactIdentityForTests(null));

it('stores exact originals, replays once and checks Project and Artifact permissions', async () => {
  const space = randomUUID(), owner = randomUUID(), viewer = randomUUID(), project = randomUUID(), otherProject = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: 'team' });
  await seedSpaceMember(db.pool, { space, user: viewer });
  await db.pool.query(
    "INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())",
    [randomUUID(), space, project, viewer],
  );
  await db.pool.query(
    "INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())",
    [otherProject, space, owner],
  );
  const home = await mkdtemp(join(tmpdir(), 'rainver-project-documents-'));
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home });
  const app = buildModuleServer(config, [artifactsModule]);
  __setArtifactIdentityForTests({ spaceId: space, userId: owner });
  const boundary = 'rainver-original-test';

  function upload(filename: string, bytes: Buffer, key = randomUUID(), target = project) {
    return app.inject({
      method: 'POST', url: `/api/v1/projects/${target}/artifacts/documents`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'idempotency-key': key },
      payload: Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
  }

  const list = () => app.inject({ url: `/api/v1/artifacts?project_id=${project}&documents_only=true` });
  const download = (id: string, scope?: string) => app.inject({
    url: `/api/v1/artifacts/${id}/export${scope ? `?project_id=${scope}` : ''}`,
  });

  const pdfParts = ['%PDF-1.4\n%\xFF\xD8\n'];
  const offsets = [0];
  for (const body of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ]) {
    offsets.push(pdfParts.join('').length);
    pdfParts.push(`${offsets.length - 1} 0 obj\n${body}\nendobj\n`);
  }
  const xref = pdfParts.join('').length;
  pdfParts.push('xref\n0 4\n0000000000 65535 f \n');
  for (const offset of offsets.slice(1)) pdfParts.push(`${String(offset).padStart(10, '0')} 00000 n \n`);
  pdfParts.push(`trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const pdf = Buffer.from(pdfParts.join(''), 'latin1');
  const docx = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Reference</w:t></w:r></w:p></w:body></w:document>'),
  }));
  try {
    expect((await upload('fake.pdf', Buffer.from('plain text'))).statusCode).toBe(422);
    expect((await upload('fake.docx', Buffer.from(zipSync({ 'readme.txt': strToU8('not a Word document') })))).statusCode).toBe(422);
    const ids: string[] = [];
    for (const [name, bytes, mime] of [
      ['申请简历.pdf', pdf, PROJECT_DOCUMENT_MIME.pdf],
      ['Reference.docx', docx, PROJECT_DOCUMENT_MIME.docx],
    ] as const) {
      const key = randomUUID();
      const result = await upload(name, bytes, key);
      expect(result.statusCode, result.body).toBe(201);
      const id = result.json().data.artifact_id;
      ids.push(id);
      expect((await upload(name, bytes, key)).json().data.artifact_id).toBe(id);
      const row = (await db.pool.query('SELECT title,storage_path,visibility,content FROM artifacts WHERE id=$1 AND project_id=$2', [id, project])).rows[0];
      expect(row).toMatchObject({ title: name, visibility: 'private', content: null });
      expect(await readFile(join(config.artifactStorageRoot, row.storage_path))).toEqual(bytes);
      const exported = await download(id, project);
      expect(exported.statusCode).toBe(200);
      expect(exported.rawPayload).toEqual(bytes);
      expect(exported.headers['content-type']).toBe(mime);
      expect(exported.headers['content-disposition']).toContain(encodeURIComponent(name));
      expect((await download(id, otherProject)).statusCode).toBe(404);
    }
    // Materialized Run files can predate the document upload and store generic MIME.
    await db.pool.query("UPDATE artifacts SET artifact_type='adapter_file', mime_type='application/octet-stream' WHERE id=$1", [ids[1]]);
    const priorFile = await download(ids[1]!, project);
    expect(priorFile.rawPayload).toEqual(docx);
    expect(priorFile.headers['content-type']).toBe(PROJECT_DOCUMENT_MIME.docx);

    const originals = await list();
    expect(originals.statusCode, originals.body).toBe(200);
    expect(originals.json().items.map((item: { id: string }) => item.id).sort()).toEqual([...ids].sort());
    expect(await readdir(join(config.artifactStorageRoot, 'project-documents'))).toHaveLength(2);

    __setArtifactIdentityForTests({ spaceId: space, userId: viewer });
    expect((await upload('CV.pdf', pdf)).statusCode).toBe(404);
    const malformed = await app.inject({
      method: 'POST', url: `/api/v1/projects/${project}/artifacts/documents`,
      headers: { 'content-type': 'multipart/form-data', 'idempotency-key': randomUUID() },
      payload: 'missing multipart boundary',
    });
    expect(malformed.statusCode, malformed.body).toBe(404);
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
    expect((await download(ids[0]!, project)).rawPayload).toEqual(pdf);
    await db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, viewer]);
    expect((await list()).json().items).toEqual([]);
    expect((await download(ids[0]!)).statusCode).toBe(404);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
