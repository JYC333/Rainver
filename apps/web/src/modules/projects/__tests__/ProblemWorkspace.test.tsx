import userEvent from '@testing-library/user-event';
import i18n from '../../../i18n';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, it, expect, vi } from 'vitest';
import type { ReactNode } from 'react';
import { useProblem } from '../problemWorkspace/useProblem';
import ProblemAreaPage from '../problemWorkspace/ProblemAreaPage';
import ResearchAreaPage from '../ResearchAreaPage';
import { inquiryApi, projectResearchApi, tasksApi } from '../../../api/client';
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space' }) }));
vi.mock('../../../core/spaceNav', async () => {
    const { Link } = await import('react-router-dom');
    return { SpaceLink: ({ children, ...p }: {
            children: ReactNode;
            to: string;
        }) => <Link {...p}>{children}</Link> };
});
vi.mock('sonner', () => ({ toast: { error: vi.fn(),success:vi.fn() } }));
vi.mock('../../../api/client', () => ({
    inquiryApi: { workspaceThreads: vi.fn(), workspaceAccess: vi.fn(), getThread: vi.fn(), problem: vi.fn(), recordProblemWork: vi.fn(), closeProblemRound: vi.fn(), recordIteration: vi.fn(), createThread: vi.fn(), linkedTasks: vi.fn(), linkTask: vi.fn(),taskResult:vi.fn(),referenceTaskResult:vi.fn(), listIterations: vi.fn() },
    notesApi: { list: vi.fn().mockResolvedValue({ items: [] }) }, tasksApi: { list: vi.fn().mockResolvedValue({ items: [] }) }, projectResearchApi: {standing:vi.fn().mockResolvedValue({enabled:true,enabled_binding_count:1,budget:{daily_limit:20,daily_used:3},batches:[],advice:[],recent_inflow:[]}),initializeArea:vi.fn(),retryStandingBatch:vi.fn().mockResolvedValue({}),actionStandingAdvice:vi.fn().mockResolvedValue({}),dismissStandingAdvice:vi.fn().mockResolvedValue({}), problemOperations: vi.fn(), startAcquisition: vi.fn(), checkpoints: vi.fn(), result: vi.fn(), adoptResult: vi.fn() }
}));
const projection = { method_version: 'problem_solving.v1', can_write: true, thread_id: 'thread', version: 1, revision: 2, round_number: 1, round_start_ref: { kind: 'thread', id: 'thread' }, current_focus: null, stages: ['frame', 'plan', 'act', 'verify', 'conclude'].map(stage => ({ stage, worked: false, has_outputs: false, running: false })), steps: [], closeouts: [], next_step_cursor: null, next_closeout_cursor: null };
function Location() { const l = useLocation(); return <output aria-label="Location">{l.pathname + l.search}</output>; }
function page(path = '/projects/project/inquiry?thread=thread') {
    return render(<MemoryRouter initialEntries={[path]}>
    <Location />
    <Routes>
    <Route path="/projects/:projectId/inquiry" element={<ProblemAreaPage />}/>
    <Route path="/projects/:projectId/research" element={<ResearchAreaPage />}/>
    <Route path="/projects/:projectId/inquiry/records" element={<p>Records</p>}/>
    </Routes>
    </MemoryRouter>);
}
beforeEach(() => { vi.clearAllMocks(); vi.mocked(inquiryApi.workspaceThreads).mockResolvedValue({ items: [{ id: 'thread', statement: 'Why fail?', kind: 'question', lifecycle_status: 'active', judgment: null }], next_cursor: null } as never); vi.mocked(inquiryApi.workspaceAccess).mockResolvedValue({ can_write: true }); vi.mocked(inquiryApi.getThread).mockResolvedValue({ id: 'thread', kind: 'question', statement: 'Why fail?', lifecycle_status: 'active', question_state: { answer_state: 'open' }, scope_boundary: 'CSV only' } as never); vi.mocked(inquiryApi.problem).mockResolvedValue(projection as never); vi.mocked(inquiryApi.linkedTasks).mockResolvedValue({ items: [], next_cursor: null } as never); vi.mocked(projectResearchApi.problemOperations).mockResolvedValue({ items: [], next_cursor: null }); vi.mocked(inquiryApi.listIterations).mockResolvedValue([]); });
it('stage navigation is read-only; explicit work and skip use canonical versioned commands', async () => {
    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    expect(screen.getByLabelText('Location')).toHaveTextContent('stage=plan');expect(screen.getByRole('button',{name:'Plan'})).toHaveAttribute('aria-pressed','true');expect(screen.getByRole('button',{name:'Frame'})).toHaveAttribute('aria-pressed','false');
    expect(inquiryApi.recordProblemWork).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Work and reason'), { target: { value: 'Compare approaches' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record selected work' }));
    await waitFor(() => expect(inquiryApi.recordProblemWork).toHaveBeenCalledWith('project', 'thread', expect.objectContaining({ method_version: 'problem_solving.v1', expected_revision: 2, stage: 'plan', reason: 'Compare approaches' })));
});
it('unchanged round uses closeout, while judgment changes use protected Iteration', async () => {
    const first = { type: 'note', id: 'shared' };
    const otherType = { type: 'artifact', id: 'shared' };
    const notes = Array.from({ length: 19 }, (_, index) => ({ type: 'note', id: `note-${index}` }));
    vi.mocked(inquiryApi.problem).mockResolvedValue({ ...projection, round_number: 2, steps: [
        { round_number: 1, context_refs: [{ type: 'note', id: 'previous-round' }] },
        { round_number: 2, context_refs: [first, otherType, { role: 'output', ref: first }, ...notes] },
    ] } as never);
    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Conclude' }));
    fireEvent.change(screen.getByLabelText('Summary and remaining gaps'), { target: { value: 'No new evidence' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Include displayed work references/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Close round' }));
    await waitFor(() => expect(inquiryApi.closeProblemRound).toHaveBeenCalledWith('project', 'thread', expect.objectContaining({
        input_refs: [first, otherType, ...notes.slice(0, 18)],
    })));
    expect(inquiryApi.recordIteration).not.toHaveBeenCalled();
});
it('read-only problems retain content and task links without write controls', async () => {
    vi.mocked(inquiryApi.problem).mockResolvedValue({ ...projection, can_write: false } as never);
    page();
    await screen.findByText('CSV only');
    expect(screen.queryByRole('button', { name: 'Edit definition' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Citing notes' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Record selected work' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Linked tasks' }));
    await screen.findByRole('heading', { name: 'Linked Tasks' });
    expect(screen.queryByRole('button', { name: 'Create and link Task' })).not.toBeInTheDocument();
});
it.each([['?research=new&thread=thread&keep=one', '/inquiry?thread=thread&keep=one&section=research'], ['?tab=focus', '/inquiry?section=research'], ['?tab=runs&open=old&workflow_id=wf', '/inquiry/records?tab=runs&open=old&workflow_id=wf'], ['?tab=standing', '/inquiry?section=standing']])('preserves old deep link %s without creating work', async (q, destination) => {
    page('/projects/project/research' + q);
    await waitFor(() => expect(screen.getByLabelText('Location')).toHaveTextContent('/projects/project' + destination));
    expect(inquiryApi.createThread).not.toHaveBeenCalled();
    expect(projectResearchApi.startAcquisition).not.toHaveBeenCalled();
});
it('keeps a newer projection when an earlier quiet read finishes last', async () => {
    const { result } = renderHook(() => useProblem('project', 'thread'));
    await waitFor(() => expect(result.current.projection?.revision).toBe(2));
    let finish!: (value: Awaited<ReturnType<typeof inquiryApi.problem>>) => void;
    vi.mocked(inquiryApi.problem)
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce({ ...projection, revision: 3 } as never);
    act(() => { void result.current.refresh(true); });
    await act(async () => result.current.refresh());
    expect(result.current.projection?.revision).toBe(3);
    await act(async () => finish(projection as never));
    expect(result.current.projection?.revision).toBe(3);
});
it('applies a slow quiet result while the next quiet read is still pending', async () => {
    const { result } = renderHook(() => useProblem('project', 'thread'));
    await waitFor(() => expect(result.current.projection?.revision).toBe(2));
    type Projection = Awaited<ReturnType<typeof inquiryApi.problem>>;
    let finishEarlier!: (value: Projection) => void;
    let finishLater!: (value: Projection) => void;
    vi.mocked(inquiryApi.problem)
        .mockReturnValueOnce(new Promise(resolve => { finishEarlier = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { finishLater = resolve; }));
    act(() => {
        void result.current.refresh(true);
        void result.current.refresh(true);
    });
    await act(async () => finishEarlier({ ...projection, revision: 3 } as never));
    expect(result.current.projection?.revision).toBe(3);
    await act(async () => finishLater({ ...projection, revision: 4 } as never));
    expect(result.current.projection?.revision).toBe(4);
});
it('keeps the projection on a quiet read failure and clears it on refusal', async () => {
    const { result } = renderHook(() => useProblem('project', 'thread'));
    await waitFor(() => expect(result.current.projection?.revision).toBe(2));
    vi.mocked(inquiryApi.problem).mockRejectedValueOnce(new Error('network unavailable'));
    await act(async () => result.current.refresh(true));
    expect(result.current.projection?.revision).toBe(2);
    expect(result.current.error).toBeNull();

    let refuse!: (reason: Error) => void;
    let finish!: (value: Awaited<ReturnType<typeof inquiryApi.problem>>) => void;
    vi.mocked(inquiryApi.problem)
        .mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }))
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    act(() => {
        void result.current.refresh(true);
        void result.current.refresh(true);
    });
    await act(async () => refuse(Object.assign(new Error('Forbidden'), { status: 403 })));
    expect(result.current.detail).toBeNull();
    expect(result.current.error).toBe('Forbidden');
    await act(async () => finish(projection as never));
    expect(result.current.projection).toBeNull();

    await act(async () => result.current.refresh());
    expect(result.current.projection?.revision).toBe(2);
});
it('clears the workspace as soon as one poll read is refused', async () => {
    const { result } = renderHook(() => useProblem('project', 'thread'));
    await waitFor(() => expect(result.current.projection?.revision).toBe(2));
    const controller = new AbortController();
    vi.mocked(inquiryApi.getThread).mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    vi.mocked(inquiryApi.problem).mockImplementationOnce((_project, _thread, _cursors, options) =>
        new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })));
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.refresh(true, controller.signal); });
    expect(result.current.detail).toBeNull();
    expect(result.current.projection).toBeNull();
    expect(result.current.error).toBe('Forbidden');
    await act(async () => {
        controller.abort();
        await pending;
    });
    expect(result.current.error).toBe('Forbidden');
});
it('a late response cannot replace another selected problem', async () => {
    let resolve!: (v: never) => void;
    vi.mocked(inquiryApi.getThread).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    vi.mocked(inquiryApi.workspaceThreads).mockResolvedValue({ items: [{ id: 'other', statement: 'Other problem', kind: 'question' }], next_cursor: null } as never);
    page();
    fireEvent.click(await screen.findByRole('button', { name: 'Other problem' }));
    await screen.findByText('CSV only');
    await act(async () => resolve({ id: 'thread', statement: 'STALE PRIVATE BODY', kind: 'question' } as never));
    expect(screen.queryByText('STALE PRIVATE BODY')).not.toBeInTheDocument();
});

it.each(['success', 'failure'])('ignores a late initial task read %s after linking a task', async outcome => {
    let finishInitialRead!: () => void;
    vi.mocked(inquiryApi.linkedTasks)
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
            finishInitialRead = () => outcome === 'success'
                ? resolve({ items: [], next_cursor: null })
                : reject(new Error('Initial task read failed'));
        }))
        .mockResolvedValueOnce({
            items: [{ id: 'linked-task', title: 'Verify import', status: 'done', roles: ['investigates'] }],
            next_cursor: null,
        } as never);

    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Linked tasks' }));
    fireEvent.change(await screen.findByLabelText('New Task title'), { target: { value: 'Verify import' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and link Task' }));
    expect(await screen.findByRole('link', { name: 'Verify import' })).toBeInTheDocument();

    await act(async () => { finishInitialRead(); });

    expect(screen.getByRole('link', { name: 'Verify import' })).toBeInTheDocument();
    expect(screen.queryByText('Initial task read failed')).not.toBeInTheDocument();
});

it('preserves an existing task picker error when the linked task list succeeds', async () => {
    let finishLinkedRead!: () => void;
    vi.mocked(tasksApi.list).mockRejectedValueOnce(new Error('Task choices failed'));
    vi.mocked(inquiryApi.linkedTasks).mockImplementationOnce(() => new Promise(resolve => {
        finishLinkedRead = () => resolve({ items: [], next_cursor: null });
    }));

    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Linked tasks' }));
    expect(await screen.findByText('Task choices failed')).toBeInTheDocument();

    await act(async () => { finishLinkedRead(); });

    expect(screen.getByRole('alert')).toHaveTextContent('Task choices failed');
});

it('loads each existing task page once even if More is clicked twice', async () => {
    const taskPage = (id: string, title: string) => ({ items: [{ id, title }], total: 3 } as never);
    let finishSecondPage!: () => void;
    vi.mocked(tasksApi.list)
        .mockResolvedValueOnce(taskPage('first', 'First task'))
        .mockImplementationOnce(() => new Promise(resolve => {
            finishSecondPage = () => resolve(taskPage('second', 'Second task'));
        }))
        .mockResolvedValueOnce(taskPage('third', 'Third task'));

    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Linked tasks' }));
    const more = await screen.findByRole('button', { name: 'More existing Tasks' });
    act(() => {
        fireEvent.click(more);
        fireEvent.click(more);
    });
    expect(more).toBeDisabled();
    expect(tasksApi.list).toHaveBeenCalledTimes(2);

    await act(async () => { finishSecondPage(); });
    expect(more).toBeEnabled();
    fireEvent.click(more);
    await waitFor(() => expect(more).not.toBeInTheDocument());
    expect(tasksApi.list).toHaveBeenLastCalledWith({ project_id: 'project', limit: '100', offset: '2' });

    await userEvent.click(screen.getByRole('button', { name: 'Existing Task' }));
    expect(screen.getAllByRole('option', { name: 'Second task' })).toHaveLength(1);
    expect(screen.getByRole('option', { name: 'Third task' })).toBeInTheDocument();
});

it('keeps task result reasons separate from linking and from other task results', async () => {
    vi.mocked(inquiryApi.linkedTasks).mockResolvedValue({
        items: [
            { id: 'first', title: 'First task', status: 'done', roles: ['investigates'] },
            { id: 'second', title: 'Second task', status: 'done', roles: ['investigates'] },
        ],
        next_cursor: null,
    } as never);
    vi.mocked(inquiryApi.taskResult).mockImplementation(async (_project, _thread, taskId) => ({
        task_id: taskId, status: 'done', artifacts: [], artifacts_truncated: false, task_work_path: '/tasks/' + taskId,
    }));

    page();
    await screen.findByText('CSV only');
    fireEvent.click(screen.getByRole('button', { name: 'Linked tasks' }));
    const viewButtons = await screen.findAllByRole('button', { name: 'View result' });
    fireEvent.click(viewButtons[0]);
    const reason = await screen.findByLabelText('Result applicability and reason');
    fireEvent.change(reason, { target: { value: 'First task reproduced the issue' } });
    fireEvent.change(screen.getByLabelText('New Task title'), { target: { value: 'Follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create and link Task' }));
    await waitFor(() => expect(inquiryApi.linkTask).toHaveBeenCalledWith('project', 'thread', expect.objectContaining({
        task: { title: 'Follow-up' }, reason: 'Work toward this problem',
    })));

    fireEvent.click(screen.getAllByRole('button', { name: 'View result' })[1]);
    await waitFor(() => expect(screen.getByRole('link', { name: 'Open Task' })).toHaveAttribute('href', '/projects/project/tasks/second'));
    expect(screen.getByLabelText('Result applicability and reason')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Reference result for verification' })).toBeDisabled();
});

it('creates a linked Task through P4 and references an actual Task result explicitly',async()=>{
 vi.mocked(inquiryApi.linkedTasks).mockResolvedValue({items:[{id:'task',title:'Check import',status:'done',roles:['investigates']}],next_cursor:null} as never);
 vi.mocked(inquiryApi.taskResult).mockResolvedValue({task_id:'task',status:'done',artifacts:[{id:'artifact',role:'output'}],artifacts_truncated:false,task_work_path:'/tasks/task'});
 page();await screen.findByText('CSV only');fireEvent.click(screen.getByRole('button',{name:'Linked tasks'}));fireEvent.change(await screen.findByLabelText('New Task title'),{target:{value:'Verify result'}});fireEvent.click(screen.getByRole('button',{name:'Create and link Task'}));await waitFor(()=>expect(inquiryApi.linkTask).toHaveBeenCalledWith('project','thread',expect.objectContaining({task:{title:'Verify result'}})));
 fireEvent.click(await screen.findByRole('button',{name:'View result'}));fireEvent.change(await screen.findByLabelText('Result applicability and reason'),{target:{value:'Reproduced independently'}});fireEvent.click(screen.getByRole('button',{name:'Reference result for verification'}));await waitFor(()=>expect(inquiryApi.referenceTaskResult).toHaveBeenCalledWith('project','thread','task',expect.objectContaining({stage:'verify',work_kind:'reference_result',output_refs:[{type:'artifact',id:'artifact'}]})));
});
it('changed judgment goes through protected Iteration instead of an ordinary work patch',async()=>{
 page();await screen.findByText('CSV only');fireEvent.click(screen.getByRole('button',{name:'Conclude'}));await userEvent.click(screen.getByLabelText('Judgment change'));await userEvent.click(screen.getByRole('option',{name:'Record a changed judgment'}));fireEvent.change(screen.getByLabelText('Updated answer'),{target:{value:'Malformed CSV input'}});fireEvent.change(screen.getByLabelText('Summary and remaining gaps'),{target:{value:'Reproduction identifies the cause'}});fireEvent.click(screen.getByRole('button',{name:'Close round'}));await waitFor(()=>expect(inquiryApi.recordIteration).toHaveBeenCalledWith('project','thread',expect.objectContaining({round_intent:'close_round',current_answer_summary:'Malformed CSV input',method_version:'problem_solving.v1'})));expect(inquiryApi.closeProblemRound).not.toHaveBeenCalled();
});
it('translates the problem controls without starting work',async()=>{
 await act(async()=>{await i18n.changeLanguage('zh-CN')});try{page();await screen.findByRole('heading',{name:'问题推进'});expect(await screen.findByRole('button',{name:'制定方案'})).toBeInTheDocument();expect(inquiryApi.recordProblemWork).not.toHaveBeenCalled()}finally{await act(async()=>{await i18n.changeLanguage('en')})}
});

it('records explicit skip and return facts without closing a round or changing judgment',async()=>{
 page();await screen.findByText('CSV only');fireEvent.click(screen.getByRole('button',{name:'Plan'}));await userEvent.click(screen.getByLabelText('Work action'));await userEvent.click(screen.getByRole('option',{name:'Skip this stage'}));fireEvent.change(screen.getByLabelText('Work and reason'),{target:{value:'Use a known method'}});fireEvent.click(screen.getByRole('button',{name:'Record selected work'}));await waitFor(()=>expect(inquiryApi.recordProblemWork).toHaveBeenCalledWith('project','thread',expect.objectContaining({stage:'act',work_kind:'select_method',selection_kind:'skip',skipped_stages:['plan']})));
 await waitFor(()=>expect(screen.getByRole('button',{name:'Record selected work'})).toBeDisabled());await userEvent.click(screen.getByLabelText('Work action'));await userEvent.click(screen.getByRole('option',{name:'Return to this stage'}));fireEvent.change(screen.getByLabelText('Work and reason'),{target:{value:'Compare another approach'}});fireEvent.click(screen.getByRole('button',{name:'Record selected work'}));await waitFor(()=>expect(inquiryApi.recordProblemWork).toHaveBeenLastCalledWith('project','thread',expect.objectContaining({stage:'plan',selection_kind:'return'})));expect(inquiryApi.closeProblemRound).not.toHaveBeenCalled();expect(inquiryApi.recordIteration).not.toHaveBeenCalled();
});

it('old standing links reach the real monitoring panel with budget, inflow and actionable advice without creating a Focus workbench',async()=>{
 vi.mocked(projectResearchApi.standing).mockResolvedValue({enabled:true,enabled_binding_count:1,budget:{daily_limit:20,daily_used:3},batches:[{id:'batch',status:'failed',error:'Previous comparison failed'}],advice:[{id:'advice',source_title:'Paper',detail:'New direction',action_id:'source.raise_as_question',affected_sections_json:[]}],recent_inflow:[{source_item_id:'item',title:'Recent material',triage_status:'relevant'}]} as never);
 page('/projects/project/research?tab=standing');await screen.findByRole('heading',{name:'Standing research'});expect(screen.getByText('Recent material')).toBeInTheDocument();await waitFor(()=>expect(screen.getByRole('button',{name:'Retry comparison'})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'Retry comparison'}));await waitFor(()=>expect(projectResearchApi.retryStandingBatch).toHaveBeenCalledWith('project','batch'));fireEvent.click(screen.getByRole('button',{name:'Create question'}));await waitFor(()=>expect(projectResearchApi.actionStandingAdvice).toHaveBeenCalledWith('project','advice'));fireEvent.click(screen.getByRole('button',{name:'Dismiss advice from Paper'}));await waitFor(()=>expect(projectResearchApi.dismissStandingAdvice).toHaveBeenCalledWith('project','advice'));expect(screen.queryByText('Focus workbench')).not.toBeInTheDocument();
});
it('standing overview remains readable but disables writes for read-only Project access',async()=>{
 vi.mocked(inquiryApi.workspaceAccess).mockResolvedValue({can_write:false});vi.mocked(projectResearchApi.standing).mockResolvedValue({enabled:true,enabled_binding_count:1,budget:{daily_limit:20,daily_used:3},batches:[{id:'batch',status:'failed'}],advice:[],recent_inflow:[]} as never);page('/projects/project/inquiry?section=standing');expect(await screen.findByRole('button',{name:'Retry comparison'})).toBeDisabled();expect(inquiryApi.createThread).not.toHaveBeenCalled();
});

it('creates a typed human hypothesis from the Project problem workspace',async()=>{
 vi.mocked(inquiryApi.createThread).mockResolvedValue({id:'created'} as never);
 page('/projects/project/inquiry');
 fireEvent.change(await screen.findByLabelText('Problem statement'),{target:{value:'Depth explains the result'}});
 await userEvent.click(screen.getByLabelText('Problem type'));await userEvent.click(screen.getByRole('option',{name:'Hypothesis'}));
 fireEvent.click(screen.getByRole('button',{name:'Create problem'}));
 await waitFor(()=>expect(inquiryApi.createThread).toHaveBeenCalledWith('project',{kind:'hypothesis',statement:'Depth explains the result'}));
 await waitFor(()=>expect(screen.getByLabelText('Location')).toHaveTextContent('thread=created'));
});
