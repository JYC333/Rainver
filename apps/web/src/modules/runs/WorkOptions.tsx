import { useState } from 'react'
import { RUN_TERMINAL_STATUS_VALUES } from '@rainver/protocol'
import type { Run } from '../../types/api'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import { PersonalContextPanel } from './PersonalContextPanel'
import { SaveWorkflowAction } from './SaveWorkflowAction'

const TERMINAL = new Set<string>(RUN_TERMINAL_STATUS_VALUES)

/** Occasional choices about finished or running work; nothing is read until the person opens them. */
export function WorkOptions({ run }: { run: Run }) {
  const { t } = useAppTranslation()
  const { spaces, personalSpaceId, userId } = useSpace()
  const [open, setOpen] = useState(false)
  return <details className="text-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">{t('work_ui.options')}</summary>
    {open && <div className="mt-2 space-y-3">
      <div className="flex flex-wrap items-start gap-2">
        {/* Both act in the work's own Space, whichever page this is open on. */}
        <ContentAccessControl resourceType="run" resourceId={run.id} ownerUserId={run.owner_user_id ?? null} spaceId={run.space_id}
          fallback={<p className="text-xs text-muted-foreground">{t('work_ui.options_access_owner')}</p>} />
        <SaveWorkflowAction run={run} />
      </div>
      {run.status !== 'succeeded' && run.status !== 'degraded' && <p className="text-xs text-muted-foreground">{t('work_ui.options_workflow_later')}</p>}
      <PersonalContextPanel run={run} currentUserId={userId} personalSpaceId={personalSpaceId} spaces={spaces} ended={TERMINAL.has(run.status)} />
    </div>}
  </details>
}
