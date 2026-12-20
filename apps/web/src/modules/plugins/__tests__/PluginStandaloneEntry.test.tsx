import { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { pluginFrontendEntries } from '@rainver/protocol';
import { StandaloneProjects, StandaloneWorkspace } from '../PluginStandaloneEntry';
import { pluginsApi, projectsApi, queryOperation } from '../../../api/client';

// The Space context's own value: one array per membership read, kept between renders.
const spaceState = vi.hoisted(() => ({ value: { userId: 'user', activeSpaceId: 'space', preferredSpaceId: 'space', spaces: [] as { id: string; name: string }[], spacesLoading: false } }));
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => spaceState.value }));
vi.mock('../useEffectivePlugins', () => ({ useEffectivePlugins: () => ({ isEnabled: () => true }) }));
vi.mock('../manifestCatalog', async () => {
  const { probeManifest, input } = await import('../../../../../../server/test/fixtures/pluginOperation/manifest');
  const manifest = {
    ...probeManifest, id: 'apply_probe', name: 'Applications', project_binding: 'required', jobs: undefined, schedules: undefined, proposalTypes: undefined,
    permissions: { agent: true },
    web: { entries: [
      { id: 'records', title: 'Records', icon: 'notebook', placements: ['project.area'] },
      { id: 'people', title: 'People', icon: 'notebook', placements: ['project.area'] },
      { id: 'summary', title: 'Summary', icon: 'notebook', placements: ['project.overview.card'] },
    ] },
    operations: [{ id: 'plugin.apply_probe.record.list', version: 1, title: 'List', description: 'List', kind: 'query', side_effects: 'none', data_class: 'non_sensitive', input_schema: input.pick({}).extend({ project_id: input.shape.key }).strict(), output_schema: input.pick({}), gate_class: null }],
  };
  const projectLayout = {
    overview: 'summary', overviewLabel: 'Overview', areas: [],
    primary: [{ entry: 'people' }, { entry: 'records' }, { area: 'board' }],
    standalone: { path: 'apply', home: 'records', title: 'Probe applications' },
  };
  // The view only uses host links, so where they lead is the host's choice.
  const view = { default: {
    records: ({ ctx }: { ctx: { ui: { EntryLink: React.ComponentType<{ entry: string; search?: string; children: React.ReactNode }>; hasProjectOverview: boolean; renderAgentSetup: (shortcut: { label: string; setupEntry: string }) => React.ReactNode } } }) =>
      <div>Records view {ctx.ui.hasProjectOverview ? 'with overview' : 'without overview'}<ctx.ui.EntryLink entry="people" search="?contact=c1">Open contact</ctx.ui.EntryLink>
        <span data-testid="assistant">{ctx.ui.renderAgentSetup({ label: 'Ask the assistant', setupEntry: 'records' })}</span></div>,
    people: () => <div>People view</div>,
    summary: () => <div>Summary view</div>,
  } };
  // A second package whose standalone home is its overview, as a real package's may be.
  const plugins = [{ manifest, projectLayout, load: async () => view },
    { manifest: { ...manifest, id: 'desk_probe' }, projectLayout: { ...projectLayout, standalone: { ...projectLayout.standalone, path: 'desk', home: 'summary' } }, load: async () => view }];
  return { bundledOperationPlugins: plugins, bundledPlugin: (id: string) => plugins.find(p => p.manifest.id === id), manifestModules: [] };
});
vi.mock('../../../api/client', () => ({
  pluginsApi: { list: vi.fn() },
  projectsApi: { get: vi.fn(), list: vi.fn(), streamUpdates: vi.fn().mockResolvedValue(undefined) },
  queryOperation: vi.fn(),
  callOperation: vi.fn(),
  queryPluginOperation: vi.fn(),
  callPluginOperation: vi.fn(),
}));

const project = { id: 'project', space_id: 'space', name: 'PhD 2027', overview_template: 'apply_probe', current_user_can_read: true, current_user_can_write: true };
beforeEach(async () => {
  vi.resetAllMocks();
  spaceState.value = { ...spaceState.value, spaces: [], spacesLoading: false };
  vi.mocked(projectsApi.get).mockResolvedValue(project as never);
  vi.mocked(projectsApi.streamUpdates).mockResolvedValue(undefined);
  vi.mocked(queryOperation).mockResolvedValue({ status: 'succeeded', data: { project_id: 'project', can_manage: true, items: [
    { plugin_id: 'apply_probe', name: 'Applications', version: '1.0.0', status: 'bound', plugin_enabled: true, effective: true, bound_at: null, unbound_at: null },
  ] } } as never);
  const { bundledOperationPlugins } = await import('../manifestCatalog');
  vi.mocked(pluginsApi.list).mockResolvedValue({ items: bundledOperationPlugins.map(p => ({
    descriptor: { id: p.manifest.id, version: p.manifest.version, frontend_entries: pluginFrontendEntries(p.manifest) }, effective: { enabled: true },
  })) } as never);
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}
const at = (url: string) => render(<MemoryRouter initialEntries={[url]}><Where /><Routes>
  <Route path="/spaces/:spaceId/apply/projects/:projectId/*" element={<StandaloneWorkspace pluginId="apply_probe" />} />
</Routes></MemoryRouter>);
const where = () => screen.getByTestId('where').textContent;

it('opens the home entry, keeps entry links inside the standalone frame and opens the same place in Rainver', async () => {
  at('/spaces/space/apply/projects/project?contact=kept');
  await waitFor(() => expect(where()).toBe('/spaces/space/apply/projects/project/records?contact=kept'));
  // The Project uses this package's layout, so the view behaves as under the Project overview.
  await screen.findByText(/Records view with overview/);
  const navigation = await screen.findByRole('navigation', { name: 'Entry navigation' });
  expect(screen.getByText('PhD 2027')).toBeInTheDocument();
  expect([...navigation.querySelectorAll('a')].map(link => [link.textContent, link.getAttribute('href')])).toEqual([
    ['People', '/spaces/space/apply/projects/project/people'],
    ['Records', '/spaces/space/apply/projects/project/records'],
  ]);
  expect(screen.getByRole('link', { name: 'Open in Rainver' }).getAttribute('href'))
    .toBe('/spaces/space/projects/project/plugins/apply_probe/records?contact=kept');

  fireEvent.click(screen.getByRole('link', { name: 'Open contact' }));
  await screen.findByText('People view');
  expect(where()).toBe('/spaces/space/apply/projects/project/people?contact=c1');
  expect(screen.getByRole('link', { name: 'Open in Rainver' }).getAttribute('href'))
    .toBe('/spaces/space/projects/project/plugins/apply_probe/people?contact=c1');
});

it('shows no Project name, navigation or Rainver link to someone who cannot read the Project', async () => {
  vi.mocked(projectsApi.get).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
  at('/spaces/space/apply/projects/project/records');
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByText('PhD 2027')).toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Entry navigation' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open in Rainver' })).toBeNull();
  expect(screen.queryByText(/Records view/)).toBeNull();
});

it('offers no assistant shortcut, which needs the Project chat this frame does not have', async () => {
  at('/spaces/space/apply/projects/project/records');
  await screen.findByText(/Records view/);
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(screen.getByTestId('assistant')).toBeEmptyDOMElement();
});

const bindings = (bound: boolean) => ({ status: 'succeeded', data: { project_id: 'project', can_manage: true, items: [
  { plugin_id: 'apply_probe', name: 'Applications', version: '1.0.0', status: bound ? 'bound' : 'unbound', plugin_enabled: true, effective: bound, bound_at: null, unbound_at: null },
] } });

it.each([
  ['the package is unbound', () => vi.mocked(queryOperation).mockResolvedValue(bindings(false) as never)],
  ['the package is turned off', () => vi.mocked(pluginsApi.list).mockResolvedValue({ items: [] } as never)],
  ['read access is revoked', () => vi.mocked(projectsApi.get).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }))],
])('drops the Project name, navigation and Rainver link when %s during the visit', async (_case, lose) => {
  at('/spaces/space/apply/projects/project/records');
  await screen.findByText(/Records view/);
  await screen.findByRole('navigation', { name: 'Entry navigation' });
  lose();
  // The slot's own recheck (focus, poll or a refused read) is what finds the loss; the frame follows it.
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByText('PhD 2027')).toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Entry navigation' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open in Rainver' })).toBeNull();
});

it('shows no navigation or Rainver link for a readable Project whose package is not bound', async () => {
  vi.mocked(queryOperation).mockResolvedValue(bindings(false) as never);
  at('/spaces/space/apply/projects/project/records');
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByRole('navigation', { name: 'Entry navigation' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open in Rainver' })).toBeNull();
});

const deskBinding = (bound: boolean) => ({ ...bindings(bound), data: { ...bindings(bound).data, items: bindings(bound).data.items.map(item => ({ ...item, plugin_id: 'desk_probe' })) } });
const desk = () => render(<MemoryRouter initialEntries={['/spaces/space/desk/projects/project/summary']}><Where /><Routes>
  <Route path="/spaces/:spaceId/desk/projects/:projectId/*" element={<StandaloneWorkspace pluginId="desk_probe" />} />
</Routes></MemoryRouter>);

it.each([['active', false], ['archived', true]])('heads the overview of an %s Project as the Project page does', async (status, archived) => {
  vi.mocked(queryOperation).mockResolvedValue(deskBinding(true) as never);
  vi.mocked(projectsApi.get).mockResolvedValue({ ...project, status } as never);
  desk();
  await screen.findByText('Summary view');
  expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
  expect(screen.queryAllByText('Archived')).toHaveLength(archived ? 1 : 0);
});

it.each([
  ['cannot be read', () => vi.mocked(projectsApi.get).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }))],
  ['is not bound', () => vi.mocked(queryOperation).mockResolvedValue(deskBinding(false) as never)],
])('never heads the overview of a Project that %s, while asking or after the refusal', async (_case, refuse) => {
  vi.mocked(queryOperation).mockResolvedValue(deskBinding(true) as never);
  refuse();
  const headings: string[] = [];
  const seen = new MutationObserver(() => { for (const heading of document.querySelectorAll('h1')) headings.push(heading.textContent ?? ''); });
  seen.observe(document.body, { childList: true, subtree: true });
  desk();
  expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
  await screen.findByText('This module is disabled or you no longer have access.');
  seen.disconnect();
  expect(headings).not.toContain('Overview');
  expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
  expect(screen.queryByText('Archived')).toBeNull();
  expect(screen.queryByText('PhD 2027')).toBeNull();
});

it('takes the overview heading away when the package is unbound during the visit', async () => {
  vi.mocked(queryOperation).mockResolvedValue(deskBinding(true) as never);
  desk();
  await screen.findByRole('heading', { level: 1, name: 'Overview' });
  vi.mocked(queryOperation).mockResolvedValue(deskBinding(false) as never);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
});

it('sends an undeclared entry to the home entry', async () => {
  at('/spaces/space/apply/projects/project/summary');
  await waitFor(() => expect(where()).toBe('/spaces/space/apply/projects/project/records'));
});

/** Commits of the list page; a page that keeps re-reading keeps committing. */
async function settledCommits(element: React.ReactElement) {
  let commits = 0;
  render(<MemoryRouter initialEntries={['/apply']}><Profiler id="projects" onRender={() => { commits++; }}>{element}</Profiler></MemoryRouter>);
  const after = async () => { await act(() => new Promise(resolve => setTimeout(resolve, 50))); return commits; };
  return { after };
}

it('reads each Space\'s Project list once and then stays still', async () => {
  spaceState.value = { ...spaceState.value, spaces: [{ id: 'space', name: 'Home' }, { id: 'lab', name: 'Lab' }] };
  vi.mocked(projectsApi.list).mockImplementation(async (_query, options) => ({ items: [
    { id: `${options?.spaceId}-project`, space_id: options?.spaceId, name: `PhD ${options?.spaceId}`, overview_template: 'apply_probe', current_user_can_read: true },
    { id: `${options?.spaceId}-other`, space_id: options?.spaceId, name: `Other ${options?.spaceId}`, overview_template: null, current_user_can_read: true },
  ] }) as never);
  const page = await settledCommits(<StandaloneProjects pluginId="apply_probe" />);
  expect((await screen.findByRole('link', { name: /PhD space/ })).getAttribute('href')).toBe('/spaces/space/apply/projects/space-project/records');
  expect(screen.getByRole('link', { name: /PhD lab/ }).getAttribute('href')).toBe('/spaces/lab/apply/projects/lab-project/records');
  expect(screen.queryByText(/Other/)).toBeNull();
  const settled = await page.after();
  expect(await page.after()).toBe(settled);
  expect(vi.mocked(projectsApi.list).mock.calls.map(([, options]) => options?.spaceId)).toEqual(['space', 'lab']);
});

it('settles on the empty state when the person has no Space to read', async () => {
  const page = await settledCommits(<StandaloneProjects pluginId="apply_probe" />);
  await screen.findByText('No projects you can open here yet.');
  const settled = await page.after();
  expect(await page.after()).toBe(settled);
  expect(projectsApi.list).not.toHaveBeenCalled();
});
