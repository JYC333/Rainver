import type { AssistantTransfer, AssistantPreview, ConversationInputPart, PersonalAssistantThread, PersonalAssistantConversation, PersonalAssistantModelSettings, PersonalAssistantRead, PersonalAssistantReadResult, PersonalAssistantTurnReceipt, WechatReplyModel } from '@rainver/protocol'
import { operationAt } from './operations'
import { get, post, request } from './transport'

const base = '/me/assistant'
const account = { includeSpaceContext: false }

export const personalAssistantApi = {
  threads: (signal: AbortSignal) => get<{ items: PersonalAssistantThread[]; primary?: PersonalAssistantThread }>(base + '/threads', { ...account, signal }),
  createThread: (key: string, source_id?: string) => operationAt<PersonalAssistantThread>('POST', base + '/threads', { source_id }, key, account),
  link: (session_id: string, project_id: string | null) =>
    operationAt('POST', base + '/threads/link', { session_id, project_id }, crypto.randomUUID(), account),
  preview: (input: AssistantTransfer) =>
    operationAt<AssistantPreview>('POST', base + '/transfer/preview', input, crypto.randomUUID(), account),
  transfer: (input: AssistantTransfer, preview_id: string) =>
    operationAt('POST', base + '/transfer/send', { ...input, preview_id }, preview_id, account),
  /** `requestId`: a send whose receipt was not received, answered with whether its turn failed (`request`). */
  conversation: (signal: AbortSignal, offset = 0, requestId?: string, sessionId?: string) =>
    get<PersonalAssistantConversation>(`${base}?offset=${offset}${sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : ''}${requestId ? `&request_id=${encodeURIComponent(requestId)}` : ''}`, { ...account, signal }),
  latestReply: (signal: AbortSignal) => get<{ reply_id: string | null }>(base + '/latest-reply', { ...account, signal }),
  models: (signal: AbortSignal) => get<PersonalAssistantModelSettings>(base + '/model', { ...account, signal }),
  select: (selection: WechatReplyModel) => request<PersonalAssistantModelSettings>('PUT', base + '/model', selection, account),
  /** Each row a turn reads is judged live by its Space; nothing the composer showed is sent with it. */
  send: (text: string, requestId: string, inputParts: ConversationInputPart[], sessionId?: string, options?: {literal?: true; typed_end?: number; queue?: boolean; after_run_id?: string; routing_revision?: string; participant_revision?: string; withdraw?: string}) =>
    post<PersonalAssistantTurnReceipt>(base + '/turns', { ...options, text, session_id: sessionId, request_id: requestId, input_parts: inputParts }, account),
  read: (input: PersonalAssistantRead, signal: AbortSignal) =>
    post<PersonalAssistantReadResult>(base + '/reads', input, { ...account, signal }),
}
