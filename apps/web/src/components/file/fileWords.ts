import type { StoredFile } from '@rainver/protocol'
import { ApiRequestError } from '../../api/transport'
import type { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

type Translate = ReturnType<typeof useAppTranslation>['t']

/** Where a file is shown, or that it is somewhere the person cannot see. */
export function filePlaceText(t: Translate, place: Pick<StoredFile['uses'][number], 'kind' | 'label'>): string {
  return `${t(`file_storage.place_${place.kind}`)} · ${place.label || t('file_storage.place_hidden')}`
}

/** What to say when taking something away or bringing it back failed. `final` when it was refused, so that another try is no use. */
export function removalFailure(t: Translate, error: unknown): { text: string; final: boolean } {
  if (error instanceof ApiRequestError) {
    if (error.code === 'file_restore_conflict') return { text: t('file_storage.restore_conflict'), final: true }
    if (error.status === 404 || error.code === 'operation_conflict') return { text: t('file_storage.changed'), final: true }
  }
  return { text: errMsg(error), final: false }
}
