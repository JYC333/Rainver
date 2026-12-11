import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sweepWorkspaceFilePage, workspaceFilePage } from '../src/workspaceFilePages.js';

it('resumes four-page sweep slices in byte order across deletions and earlier insertions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rainver-sweep-pages-'));
  vi.stubEnv('RAINVER_HOST_CONFIG_DIR', root);
  try {
    const directory = join(root, 'entries');
    await mkdir(directory);
    const names = ['尾', '📝', '𐀀', '\uE000', 'é', 'e\u0301', '0', 'z', '1', '2', '3'];
    await Promise.all(names.map(name => writeFile(join(directory, name), '')));
    const sorted = names.sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
    expect(await workspaceFilePage(directory, undefined, 2)).toEqual({ names: sorted.slice(0, 2), next: sorted[1] });
    const seen: string[] = [];
    const sweep = () => sweepWorkspaceFilePage(directory, 'fixture', async name => { seen.push(name); },
      () => {}, 2, root);
    const cursor = await sweep();
    expect(seen).toEqual(sorted.slice(0, 8));
    expect(cursor).toBe(sorted[7]);
    await rm(join(directory, cursor!));
    await writeFile(join(directory, '!'), '');
    expect(await sweep()).toBeUndefined();
    expect(seen).toEqual(sorted);
    seen.length = 0;
    await sweep();
    expect(seen[0]).toBe('!');
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
