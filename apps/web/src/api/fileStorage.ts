import type { FileStorageUsage, FileUseRef, OperationInput, OperationOutput, StorageAccount } from '@rainver/protocol'
import { commandReceipt, completedCommandData, operationAt, queryOperation } from './operations'
import type { RequestOptions } from './transport'

/** A person's own files across Spaces, and the instance admin's view of everybody's space. */
export const fileStorageApi = {
  async usage(input: OperationInput<'file.storage.usage'>, options?: RequestOptions): Promise<FileStorageUsage> {
    return completedCommandData(await queryOperation('file.storage.usage', input, options))
  },
  /** The next five act in the file's own Space, whichever is open. */
  remove: (spaceId: string, fileId: string, key: string): Promise<OperationOutput<'file.use.remove'>> =>
    commandReceipt('file.use.remove', { file_id: fileId }, key, { spaceId }),
  /** Takes the file away from this one place. */
  removeFrom: (spaceId: string, use: FileUseRef, key: string): Promise<OperationOutput<'file.use.remove'>> =>
    commandReceipt('file.use.remove', { use }, key, { spaceId }),
  restore: (spaceId: string, fileId: string, key: string) => commandReceipt('file.restore', { file_id: fileId }, key, { spaceId }),
  purge: (spaceId: string, fileId: string, key: string) => commandReceipt('file.purge', { file_id: fileId }, key, { spaceId }),
  /** Empties the recycle bin, one Space after another, each in as many turns as it takes. A failure ends it; what was purged before stays so. */
  async empty(spaceIds: readonly string[]): Promise<{ purged: number; failure?: unknown }> {
    let purged = 0
    try {
      for (const spaceId of spaceIds) {
        for (;;) {
          const turn = await commandReceipt('file.purge', { all: true }, crypto.randomUUID(), { spaceId })
          purged += turn.purged
          if (!turn.more || !turn.purged) break
        }
      }
    } catch (failure) {
      return { purged, failure }
    }
    return { purged }
  },
  /** Begins a copy into a Project of another Space, where `uploadState` then tells how far it is. */
  copyToSpace: ({ file_id, ...body }: OperationInput<'file.copy_to_space'>, key: string): Promise<OperationOutput<'file.copy_to_space'>> =>
    operationAt('POST', `/me/files/${encodeURIComponent(file_id)}/copies`, body, key, { includeSpaceContext: false }),
  async accounts(input: OperationInput<'file.storage.accounts'>, options?: RequestOptions): Promise<OperationOutput<'file.storage.accounts'>> {
    return completedCommandData(await queryOperation('file.storage.accounts', input, options))
  },
  setQuota: (userId: string, quotaBytes: number | null, key: string): Promise<StorageAccount> =>
    commandReceipt('file.storage.quota.set', { user_id: userId, quota_bytes: quotaBytes }, key),
}

const GIB = 1024 ** 3
/** A quota as people enter it, in the unit that `formatBytes` calls GB: rounded, but one above zero never reads as zero. */
export function quotaText(bytes: number): string {
  const rounded = Math.round(bytes / GIB * 1000) / 1000
  return rounded || !bytes ? String(rounded) : (bytes / GIB).toFixed(10).replace(/0+$/, '')
}
/** The bytes somebody entered, or null for what is no such number. Text that still shows the `current` quota means exactly that one. */
export function quotaBytes(text: string, current?: number): number | null {
  if (current !== undefined && text === quotaText(current)) return current
  const bytes = /^\d+(?:\.\d+)?$/.test(text.trim()) ? Math.round(Number(text) * GIB) : NaN
  return Number.isSafeInteger(bytes) ? bytes : null
}
