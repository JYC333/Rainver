import type { WorkDocExecutor } from '@rainver/protocol'

/** Each folder menu entry opens one of these, and each holds only its own content. */
export type WorkDocsView = 'review' | 'entries' | 'backfill' | 'settings'

/** `conflict`: what the person saw changed meanwhile and nothing was done; it was read again. */
export type RunWorkDocsFailure = 'conflict' | 'failed'
/** Runs one keyed command and reads the state again; the same intent keeps its key until it settles. Null when it was carried out. */
export type RunWorkDocsCommand = (intent: string, action: (key: string) => Promise<unknown>, success?: (result: unknown) => string | null) => Promise<RunWorkDocsFailure | null>
export type UpdateWorkDocsSettings = (patch: { enabled?: boolean; executor?: WorkDocExecutor; consolidation_provider_id?: string | null; consolidation_model?: string | null }) => void

export const today = () => new Date().toISOString().slice(0, 10)
