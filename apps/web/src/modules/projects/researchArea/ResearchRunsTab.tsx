import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { inquiryApi, projectResearchApi, projectsApi } from '../../../api/client'
import type { InquiryThread, ProjectOperation, ProjectResearchCheckpoint, ProjectResearchWorkflow } from '../../../types/api'
import { Button } from '../../../components/ui/button'
import { Card } from '../../../components/ui/card'
import { SpaceLink as Link } from '../../../core/spaceNav'
import { errMsg } from '../../../lib/utils'
import { ResearchOperationRow } from '../ResearchOperationRow'
import { toast } from 'sonner'
import { notifyReviewAttentionChanged } from '../../../core/reviewAttention'
import { researchCheckpointOperationId, researchReviewToastId } from '../researchReviewAttention'
import { registerInMemoryResidue, sessionEpoch } from '../../../lib/sessionResidue'
import { ThreadOriginBar } from '../inquiryArea/ThreadOriginBar'

/**
 * Every evidence search this Project is running, with its Checkpoint
 * controls — one row per Question or Hypothesis Thread.
 *
 * These rows belong to Research. Do not put them on an Operations page beside
 * Automations, Runs, and alerts.
 */
interface RunRecords {
  operations: ProjectOperation[]
  workflows: ProjectResearchWorkflow[]
  checkpoints: ProjectResearchCheckpoint[]
  threads: InquiryThread[]
}

type RunRead =
  | { status: 'loading'; records?: RunRecords }
  | { status: 'ready'; records: RunRecords }
  | { status: 'error'; message: string; records?: RunRecords }

export default function ResearchRunsTab({ projectId, revision = 0 }: { projectId: string; revision?: number }) {
  return <ProjectResearchRuns key={projectId} projectId={projectId} revision={revision} />
}

function ProjectResearchRuns({ projectId, revision }: { projectId: string; revision: number }) {
  const [searchParams] = useSearchParams()
  const selectedOperationId = searchParams.get('open')
  const workflowFilter = searchParams.get('workflow_id')
  const [read, setRead] = useState<RunRead>({ status: 'loading' })
  const [researchBusy, setResearchBusy] = useState<string | null>(null)
  const generation = useRef(0)

  const load = useCallback(async () => {
    const version = ++generation.current
    const epoch = sessionEpoch()
    const isCurrent = () => version === generation.current && epoch === sessionEpoch()
    setRead(previous => ({ status: 'loading', records: previous.records }))

    const failures: string[] = []
    async function readSupportingList<T>(request: Promise<T[]>): Promise<T[]> {
      try {
        return await request
      } catch (error) {
        const status = (error as { status?: number } | null)?.status
        if (status === 401) throw error
        if (status !== 403 && status !== 404) failures.push(errMsg(error))
        return []
      }
    }

    try {
      const [operations, workflows, threads] = await Promise.all([
        projectsApi.operations(projectId, 'research'),
        readSupportingList(projectResearchApi.workflows(projectId)),
        readSupportingList(inquiryApi.listThreads(projectId)),
      ])
      if (!isCurrent()) return

      // Fetch checkpoints only for Workflows represented by a visible Operation.
      const workflowIds = [...new Set(
        operations.filter(operation => operation.kind === 'research').map(operation => String(operation.progress_json.workflow_id ?? '')).filter(id => id && (!workflowFilter || id === workflowFilter)),
      )]
      const lists = await Promise.all(
        workflowIds.map(workflowId => readSupportingList(projectResearchApi.checkpoints(projectId, workflowId))),
      )
      if (!isCurrent()) return

      const records = { operations, workflows, threads, checkpoints: lists.flat() }
      setRead(failures.length
        ? { status: 'error', message: `Some research records could not be loaded. ${failures[0]}`, records }
        : { status: 'ready', records })
    } catch (error) {
      if (!isCurrent()) return
      const status = (error as { status?: number } | null)?.status
      const accessDenied = status === 401 || status === 403 || status === 404
      setRead(previous => ({
        status: 'error',
        message: errMsg(error),
        records: accessDenied ? undefined : previous.records,
      }))
    }
  }, [projectId, workflowFilter])

  useEffect(() => {
    void load()
    return () => { generation.current += 1 }
  }, [load, revision])

  useEffect(() => registerInMemoryResidue(() => {
    generation.current += 1
    setRead({ status: 'loading' })
    setResearchBusy(null)
  }), [])

  async function decideCheckpoint(checkpoint: ProjectResearchCheckpoint, decision: 'approved' | 'rejected') {
    setResearchBusy(`checkpoint-${checkpoint.id}`)
    try {
      await projectResearchApi.decideCheckpoint(projectId, checkpoint.workflow_id, checkpoint.id, { decision })
      toast.dismiss(researchReviewToastId(projectId, checkpoint.id))
      toast.success(decision === 'approved' ? 'Checkpoint approved' : 'Checkpoint rejected')
      await load()
      notifyReviewAttentionChanged()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setResearchBusy(null)
    }
  }

  async function retryOperation(operationId: string) {
    setResearchBusy('retry-operation')
    try {
      await projectResearchApi.retryOperation(projectId, operationId)
      toast.success('Research operation retry queued')
      await load()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setResearchBusy(null)
    }
  }

  async function cancelOperation(operationId: string) {
    setResearchBusy(`cancel-operation-${operationId}`)
    try {
      const result = await projectResearchApi.cancelOperation(projectId, operationId)
      toast.success(result.already_terminal
        ? 'This research operation had already stopped'
        : 'Research operation stopped; its running work is being cancelled')
      await load()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setResearchBusy(null)
    }
  }

  async function reconcileOperation(operationId: string) {
    setResearchBusy('reconcile-operation')
    try {
      await projectResearchApi.reconcileOperation(projectId, operationId)
      toast.success('Research operation status synchronized')
      await load()
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setResearchBusy(null)
    }
  }

  const records = read.records
  const { operations = [], workflows = [], threads = [], checkpoints = [] } = records ?? {}
  const researchOperations = operations.filter(operation => operation.kind === 'research'&&(!workflowFilter||operation.progress_json.workflow_id===workflowFilter||operation.progress_json.content_withheld===true))
  const workflowById = new Map(workflows.map(workflow => [workflow.id, workflow]))
  const threadById = new Map(threads.map(thread => [thread.id, thread]))
  const checkpointsByWorkflowId = new Map<string, ProjectResearchCheckpoint[]>()
  for (const checkpoint of checkpoints) {
    const workflowCheckpoints = checkpointsByWorkflowId.get(checkpoint.workflow_id)
    if (workflowCheckpoints) workflowCheckpoints.push(checkpoint)
    else checkpointsByWorkflowId.set(checkpoint.workflow_id, [checkpoint])
  }

  return (
    <div className="space-y-4">
      <ThreadOriginBar projectId={projectId}  />
      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="font-medium">Evidence searches</h2>
            <p className="text-xs text-muted-foreground">Every search this Project is running, one per Question or Hypothesis Thread — not just the last one you had open.</p>
          </div>
          <Button size="sm" variant="outline" asChild>
            {/* Question/Hypothesis definition lives on the Inquiry page — this
                routes there first so the search-setup dialog only ever opens
                for a Thread that is already picked. */}
            <Link to={`/projects/${projectId}/inquiry?section=research`}><Plus className="size-3.5" />New search</Link>
          </Button>
        </div>
        {read.status === 'loading' && <p role="status" className="text-sm text-muted-foreground">Loading evidence searches…</p>}
        {read.status === 'error' && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">{read.message}</p>
            <Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button>
          </div>
        )}
        {read.status === 'ready' && researchOperations.length === 0 && <p className="text-sm text-muted-foreground">No evidence searches yet.</p>}
        {researchOperations.map(operation => {
          const workflowId = String(operation.progress_json.workflow_id ?? '')
          const workflow = workflowById.get(workflowId)
          const thread = workflow?.primary_thread_id ? threadById.get(workflow.primary_thread_id) : undefined
          return (
            <div key={operation.id} id={`operation-${operation.id}`} className={selectedOperationId === operation.id ? 'rounded-md ring-2 ring-primary/40' : ''}>
              <ResearchOperationRow
                operation={operation}
                workflow={workflow}
                thread={thread}
                checkpoints={(checkpointsByWorkflowId.get(workflowId) ?? [])
                  .filter(checkpoint => researchCheckpointOperationId(checkpoint) === operation.id)}
                busyAction={researchBusy}
                reconciling={researchBusy === 'reconcile-operation'}
                onDecideCheckpoint={decideCheckpoint}
                onReconcileOperation={operationId => void reconcileOperation(operationId)}
                onRetryOperation={operationId => void retryOperation(operationId)}
                onCancelOperation={operationId => void cancelOperation(operationId)}
              />
            </div>
          )
        })}
      </Card>
    </div>
  )
}
