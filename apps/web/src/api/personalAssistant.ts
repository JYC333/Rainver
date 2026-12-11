import type { ConversationInputPart, PersonalAssistantConversation, PersonalAssistantModelSettings, PersonalAssistantRead, PersonalAssistantReadResult, PersonalAssistantTurnReceipt, WechatReplyModel } from '@rainver/protocol'
import { get, post, request } from './transport'

const base = '/me/assistant'
const account = { includeSpaceContext: false }

export const personalAssistantApi = {
  /** `requestId`: a send whose receipt was not received, answered with whether its turn failed (`request`). */
  conversation: (signal: AbortSignal, offset = 0, requestId?: string) =>
    get<PersonalAssistantConversation>(`${base}?offset=${offset}${requestId ? `&request_id=${encodeURIComponent(requestId)}` : ''}`, { ...account, signal }),
  latestReply: (signal: AbortSignal) => get<{ reply_id: string | null }>(base + '/latest-reply', { ...account, signal }),
  models: (signal: AbortSignal) => get<PersonalAssistantModelSettings>(base + '/model', { ...account, signal }),
  select: (selection: WechatReplyModel) => request<PersonalAssistantModelSettings>('PUT', base + '/model', selection, account),
  /** Each row a turn reads is judged live by its Space; nothing the composer showed is sent with it. */
  send: (text: string, requestId: string, inputParts: ConversationInputPart[]) =>
    post<PersonalAssistantTurnReceipt>(base + '/turns', { text, request_id: requestId, input_parts: inputParts }, account),
  read: (input: PersonalAssistantRead, signal: AbortSignal) =>
    post<PersonalAssistantReadResult>(base + '/reads', input, { ...account, signal }),
}
