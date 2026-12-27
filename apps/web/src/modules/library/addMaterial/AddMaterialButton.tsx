import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button, type ButtonProps } from '../../../components/ui/button'
import { useSpace } from '../../../contexts/SpaceContext'
import { useAppTranslation } from '../../../i18n'
import type { AddableProject } from '../../projects/reading/useProjectRight'
import { AddMaterialDialog, type Way } from './AddMaterialDialog'
import { batch, type AddPlace } from './batch'
import { useBatch } from './useBatch'

/**
 * The entry to add material: to a Project whose material the person may change, or to their own Reading, which is in their
 * Personal Space whichever Space is open. It says how a batch stands while its dialog is closed. A page that opens the dialog
 * from elsewhere too holds `way` itself.
 */
export function AddMaterialButton({ project, way, onWay, onAdded, ...button }: Pick<ButtonProps, 'className' | 'size' | 'variant'> & {
  /** The Project it adds to; null when the person cannot add there, or nobody knows yet. */
  project?: AddableProject | null
  way?: Way | null; onWay?: (way: Way | null) => void
  /** Told each time something got its place. */
  onAdded?: () => void
}) {
  const { personalSpaceId } = useSpace()
  const [own, setOwn] = useState<Way | null>(null)
  const spaceId = project?.spaceId ?? personalSpaceId, projectId = project?.id ?? null
  const place = useMemo(() => spaceId ? { spaceId, projectId } : null, [spaceId, projectId])
  if (!place || project === null) return null
  return <Entry key={`${place.spaceId}:${place.projectId}`} {...button} place={place} projectName={project?.name ?? null} way={onWay ? way ?? null : own} onWay={onWay ?? setOwn} onAdded={onAdded} />
}

function Entry({ place, projectName, way, onWay, onAdded, ...button }: Pick<ButtonProps, 'className' | 'size' | 'variant'> & {
  place: AddPlace; projectName: string | null; way: Way | null; onWay: (way: Way | null) => void; onAdded?: () => void
}) {
  const { t } = useAppTranslation()
  const state = useBatch(place), { busy, done, stopped, deciding } = state
  const [last, setLast] = useState<Way>('upload')
  const seen = useRef(done), added = useRef(onAdded)
  useEffect(() => { added.current = onAdded })
  useEffect(() => {
    if (done > seen.current) added.current?.()
    seen.current = done
  }, [done])
  useEffect(() => { if (way) setLast(way) }, [way])
  const close = () => {
    batch.tidy(place)
    onWay(null)
  }
  const label = deciding.length ? t('add_material.button_deciding', { count: deciding.length }) : busy ? t('add_material.button_busy', { count: busy })
    : stopped ? t('add_material.button_stopped', { count: stopped }) : t('add_material.button')
  return <>
    <Button {...button} onClick={() => onWay(last)}><Plus className="size-3.5" />{label}</Button>
    {way && <AddMaterialDialog place={place} projectName={projectName} state={state} way={way} onWay={onWay} onClose={close} />}
  </>
}
