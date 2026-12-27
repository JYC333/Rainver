import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { pluginFrontendEntries, type PluginOperationManifest } from '@rainver/protocol';
import { ProjectPluginNavigation } from '../ProjectPluginNavigation';
import { PluginSlot } from '../PluginSlot';
import { ProjectPluginBindingsCard } from '../ProjectPluginBindingsCard';
import { announceProjectPluginBindingsChanged, onProjectPluginBindingsChanged } from '../useProjectPluginBindings';
import { announcePluginStateChanged } from '../pluginStateEvents';
import { callOperation, pluginsApi, projectsApi, queryOperation } from '../../../api/client';
import { fakeProjectStream } from '../../../test/projectStream';

const bound = vi.hoisted(() => ({
  manifest: null as unknown as PluginOperationManifest,
}));
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'user', activeSpaceId: 'space', preferredSpaceId: 'space' }),
}));
vi.mock('../useEffectivePlugins', () => ({ useEffectivePlugins: () => ({ isEnabled: () => true }) }));
vi.mock('../manifestCatalog', async () => {
  const { probeManifest, input } = await import('../../../../../../server/test/fixtures/pluginOperation/manifest');
  const manifest = {
    ...probeManifest, id: 'bind_probe', name: 'Applications', project_binding: 'required', jobs: undefined, schedules: undefined, proposalTypes: undefined,
    permissions: { agent: true },
    web: { entries: [{ id: 'records', title: 'Applications', icon: 'notebook', placements: ['project.area', 'project.overview.card'] }] },
    operations: [{ id: 'plugin.bind_probe.record.list', version: 1, title: 'List', description: 'List', kind: 'query', side_effects: 'none', data_class: 'non_sensitive', input_schema: input.pick({}).extend({ project_id: input.shape.key }).strict(), output_schema: input.pick({}), gate_class: null },
      { id: 'plugin.bind_probe.record.write', version: 1, title: 'Write', description: 'Write', kind: 'command', side_effects: 'durable', data_class: 'non_sensitive', input_schema: input.pick({}).extend({ project_id: input.shape.key }).strict(), output_schema: input.pick({}), gate_class: null }],
  };
  const view = { default: { records: ({ctx}: {ctx: {projectRevision?: number}}) => <div>Bound records view<input aria-label="Draft" /><output>{ctx.projectRevision}</output></div> } };
  const plugins = [
    { manifest, load: async () => view },
    { manifest: probeManifest, load: async () => ({ default: { records: () => <div>Probe view</div> } }) },
  ];
  return { bundledOperationPlugins: plugins, bundledPlugin: (id: string) => plugins.find(p => p.manifest.id === id), manifestModules: [] };
});
vi.mock('../../../api/client', () => ({
  pluginsApi: { list: vi.fn() },
  projectsApi: { get: vi.fn(), streamUpdates: vi.fn().mockResolvedValue(undefined) },
  queryOperation: vi.fn(),
  callOperation: vi.fn(),
  queryPluginOperation: vi.fn(),
  callPluginOperation: vi.fn(),
}));

let state: { status: 'bound' | 'unbound' | 'available'; effective: boolean; can_manage: boolean };
const listing = () => ({ status: 'succeeded', data: { project_id: 'project', can_manage: state.can_manage, items: [{ plugin_id: 'bind_probe', name: 'Applications', version: '1.0.0', status: state.status, plugin_enabled: true, effective: state.effective, bound_at: null, unbound_at: null }] } });
beforeEach(async () => {
  vi.resetAllMocks();
  state = { status: 'available', effective: false, can_manage: true };
  const { bundledOperationPlugins } = await import('../manifestCatalog');
  bound.manifest = bundledOperationPlugins[0]!.manifest;
  vi.mocked(queryOperation).mockImplementation(async () => listing() as never);
  vi.mocked(projectsApi.get).mockResolvedValue({ current_user_can_read: true } as never);
  vi.mocked(pluginsApi.list).mockImplementation(async () => {
    const { bundledOperationPlugins } = await import('../manifestCatalog');
    return { items: bundledOperationPlugins.map(p => ({ descriptor: { id: p.manifest.id, version: p.manifest.version, frontend_entries: pluginFrontendEntries(p.manifest) }, effective: { enabled: true } })) } as never;
  });
});
const at = (element: React.ReactNode) => render(<MemoryRouter initialEntries={['/spaces/space/projects/project']}><Routes><Route path="/spaces/:spaceId/projects/:projectId" element={element} /></Routes></MemoryRouter>);

it('offers a Project-level entry only where its binding is effective, beside unbound-model entries', async () => {
  at(<ProjectPluginNavigation onNavigate={() => {}} />);
  await waitFor(() => expect(queryOperation).toHaveBeenCalledWith('official_plugin.project_binding.list', { project_id: 'project' }, { spaceId: 'space', signal: expect.any(AbortSignal) }));
  expect(screen.getByRole('link', { name: 'Records' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Applications' })).toBeNull();
  vi.mocked(queryOperation).mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.focus(window);
  const staleSignal = vi.mocked(queryOperation).mock.lastCall?.[2]?.signal;
  expect(staleSignal?.aborted).toBe(false);
  state = { status: 'bound', effective: true, can_manage: true };
  fireEvent.focus(window);
  expect(staleSignal?.aborted).toBe(true);
  await screen.findByRole('link', { name: 'Applications' });
});

it('shares one in-flight authorization across navigation, settings and the slot', async () => {
  state = { status: 'bound', effective: true, can_manage: true };
  at(<><ProjectPluginNavigation onNavigate={() => {}} /><ProjectPluginBindingsCard projectId="project" />
    <PluginSlot pluginId="bind_probe" entryId="records" /></>);
  await screen.findByText('Bound records view');
  expect(queryOperation).toHaveBeenCalledTimes(1);
  act(() => announceProjectPluginBindingsChanged('project'));
  await waitFor(() => expect(queryOperation).toHaveBeenCalledTimes(2));
});

it('keeps a Project-level slot closed until the binding is effective', async () => {
  const first = at(<PluginSlot pluginId="bind_probe" entryId="records" />);
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByText('Bound records view')).toBeNull();
  first.unmount();
  state = { status: 'bound', effective: true, can_manage: true };
  at(<PluginSlot pluginId="bind_probe" entryId="records" />);
  await screen.findByText('Bound records view');
});

it('keeps the mounted view when the window comes back and both the navigation and the slot read again', async () => {
  state = { status: 'bound', effective: true, can_manage: true };
  at(<><PluginSlot pluginId="bind_probe" entryId="records" /><ProjectPluginNavigation onNavigate={() => {}} /></>);
  const draft = await screen.findByLabelText('Draft');
  const reads = vi.mocked(queryOperation).mock.calls.length;
  // As the browser's request does: an abort rejects whoever waits for the answer.
  vi.mocked(queryOperation).mockImplementation((_id, _input, options) => new Promise((resolve, reject) => {
    options!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    setTimeout(() => resolve(listing() as never), 10);
  }));
  fireEvent.focus(window);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(vi.mocked(queryOperation).mock.calls.length).toBeGreaterThan(reads);
  expect(screen.getByLabelText('Draft')).toBe(draft);
});

it('lets an owner-level person bind with one keyed command and shows state only to others', async () => {
  vi.mocked(callOperation).mockImplementationOnce(async () => {
    state = { status: 'bound', effective: true, can_manage: true };
    return { status: 'succeeded', data: {} } as never;
  });
  const view = at(<ProjectPluginBindingsCard projectId="project" />);
  const button = await screen.findByRole('button', { name: 'Bind Applications to this Project' });
  const readsBeforeBind = vi.mocked(queryOperation).mock.calls.length;
  const announced = vi.fn();
  const unsubscribe = onProjectPluginBindingsChanged('project', announced);
  try {
    await act(async () => { fireEvent.click(button); });
    expect(queryOperation).toHaveBeenCalledTimes(readsBeforeBind + 1);
    expect(screen.getByText('Bound')).toBeInTheDocument();
    await waitFor(() => expect(callOperation).toHaveBeenCalledWith('official_plugin.project_binding.bind', { plugin_id: 'bind_probe', project_id: 'project' }, expect.any(String), { spaceId: 'space' }));
    expect(announced).toHaveBeenCalledTimes(1);

    vi.mocked(callOperation).mockImplementationOnce(async () => {
      state = { status: 'unbound', effective: false, can_manage: true };
      throw new Error('Response unavailable');
    });
    const unbind = screen.getByRole('button', { name: 'Unbind Applications from this Project' });
    await act(async () => { fireEvent.click(unbind); });
    expect(announced).toHaveBeenCalledTimes(2);
    expect(queryOperation).toHaveBeenCalledTimes(readsBeforeBind + 2);
    expect(screen.getByText('Unbound')).toBeInTheDocument();
  } finally {
    unsubscribe();
  }
  view.unmount();
  state = { status: 'bound', effective: true, can_manage: false };
  at(<ProjectPluginBindingsCard projectId="project" />);
  await screen.findByText('Bound');
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Only the Project owner or a Space owner/admin can change bindings.')).toBeTruthy();
});

it('closes an independently mounted slot as soon as its Project binding change is announced', async () => {
  state = { status: 'bound', effective: true, can_manage: true };
  at(<PluginSlot pluginId="bind_probe" entryId="records" />);
  await screen.findByText('Bound records view');
  vi.mocked(queryOperation).mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const pendingSignal = vi.mocked(queryOperation).mock.lastCall?.[2]?.signal;
  expect(pendingSignal?.aborted).toBe(false);
  state = { status: 'unbound', effective: false, can_manage: true };
  // Another Project's announcement leaves this slot alone.
  const readsBeforeAnnouncement = vi.mocked(queryOperation).mock.calls.length;
  await act(async () => { announceProjectPluginBindingsChanged('other-project'); });
  expect(queryOperation).toHaveBeenCalledTimes(readsBeforeAnnouncement);
  expect(pendingSignal?.aborted).toBe(false);
  expect(screen.getByText('Bound records view')).toBeTruthy();
  await act(async () => { announceProjectPluginBindingsChanged('project'); });
  expect(pendingSignal?.aborted).toBe(true);
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByText('Bound records view')).toBeNull();
});

it('follows an enable or disable on the Plugins page at once, in Project navigation and a mounted slot', async () => {
  state = { status: 'bound', effective: true, can_manage: true };
  at(<><ProjectPluginNavigation onNavigate={() => {}} /><PluginSlot pluginId="bind_probe" entryId="records" /></>);
  await screen.findByRole('link', { name: 'Applications' });
  await screen.findByText('Bound records view');
  // Disabled in this tab: no focus change, no poll; the announcement alone closes both.
  state = { status: 'bound', effective: false, can_manage: true };
  announcePluginStateChanged();
  await waitFor(() => expect(screen.queryByRole('link', { name: 'Applications' })).toBeNull());
  await screen.findByText('This module is disabled or you no longer have access.');
  expect(screen.queryByText('Bound records view')).toBeNull();
  state = { status: 'bound', effective: true, can_manage: true };
  announcePluginStateChanged();
  await screen.findByRole('link', { name: 'Applications' });
  await screen.findByText('Bound records view');
});

it('lets a Space admin outside the Project manage a binding while saying they cannot open its data', async () => {
  state = { status: 'bound', effective: false, can_manage: true };
  at(<ProjectPluginBindingsCard projectId="project" />);
  await screen.findByRole('button', { name: 'Unbind Applications from this Project' });
  expect(screen.getByText('You can change this binding, but only Project members can open its data.')).toBeTruthy();
});


it('forwards Project live updates to the mounted plugin without clearing the draft', async () => {
  state = { status: 'bound', effective: true, can_manage: true };
  const stream = fakeProjectStream(projectsApi.streamUpdates);
  at(<PluginSlot pluginId="bind_probe" entryId="records" />);
  const draft = await screen.findByRole('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'Keep my notes' } });
  await waitFor(() => expect(projectsApi.streamUpdates).toHaveBeenCalledWith(['space:project'], expect.any(Function), expect.anything()));
  act(() => stream.say('changed'));
  await screen.findByText('1');
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('Keep my notes');
});
