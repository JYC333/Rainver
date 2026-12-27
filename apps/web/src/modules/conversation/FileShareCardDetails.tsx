import type { ReactNode } from 'react'
import type { FileShareCard } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'

/** The card on which a person decides whether to share one of their files with a Project (`file.share.propose`). */
export const FILE_SHARE_ACTION = 'file.share.propose'

/** What accepting a file share does, shown to its owner alone. Only here, never in the Proposal's title or summary, is the file named. */
export function FileShareCardDetails({ card, pending, superseded = false }: {
  card: FileShareCard
  pending: boolean
  /** Says why a card was put aside, where nothing around it does. */
  superseded?: boolean
}) {
  const { t } = useAppTranslation()
  const k = (key: string) => t(`mixed_surfaces.file_share.${key}`)
  return (
    <div className="mt-2 space-y-2 text-xs" data-testid="file-share-card">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <Row label={k('file')}>{card.title}</Row>
        {card.file_name !== card.title && <Row label={k('file_name')}>{card.file_name}</Row>}
        <Row label={k('project')}>{card.project_name}</Row>
        <Row label={k('readers')}>{k('readers_value')}</Row>
        <Row label={k('effect')}>{k('effect_value')}</Row>
      </dl>
      {pending && <p className="text-muted-foreground">{k('nothing_yet')}</p>}
      {superseded && <p className="text-muted-foreground">{k('newer_version')}</p>}
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </>
  )
}

type Translate = (key: string, options?: Record<string, unknown>) => string

/** Why nothing was shared, in the person's language; null for a refusal that is not about files. */
export function fileShareRefusal(code: string | null | undefined, t: Translate): string | null {
  if (!code) return null
  if (code === 'file_share_right_lost') return t('mixed_surfaces.file_share.right_lost')
  return t(`add_material.reasons.${code}`, { defaultValue: '' }) || null
}
