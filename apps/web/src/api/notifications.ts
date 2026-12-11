import type { BrowserConnectorState, BrowserPageCommand, BrowserPageOutput, ProjectNotificationPreferences, WechatBindingChallenge, WechatBindingProgress, WechatConnectorState, WechatReplyModel, WechatReplyModelSettings } from '@rainver/protocol'
import { get, post, request } from './transport'

const connector = '/me/connectors/wechat'
const personal = { includeSpaceContext: false }

export const wechatConnectorApi = {
  result: (id: string, signal: AbortSignal) =>
    get<{ items: { title: string | null; space: string | null; text: string }[] }>(
      connector + '/results/' + encodeURIComponent(id), { ...personal, signal },
    ),
  state: (signal?: AbortSignal) => get<WechatConnectorState>(connector, { ...personal, signal }),
  model: (signal: AbortSignal) => get<WechatReplyModelSettings>(connector + "/model", { ...personal, signal }),
  setModel: (selection: WechatReplyModel) => request<WechatReplyModelSettings>("PUT", connector + "/model", selection, personal),
  start: () => post<WechatBindingChallenge>(connector + '/binding', {}, personal),
  poll: (id: string, signal: AbortSignal, pin?: string) =>
    post<WechatBindingProgress>(connector + '/binding/poll', { id, pin }, { ...personal, signal }),
  cancel: (id: string) => post<WechatConnectorState>(connector + '/binding/cancel', { id }, personal),
  refresh: () => post<WechatConnectorState>(connector + '/context', {}, personal),
  disconnect: () => request<WechatConnectorState>('DELETE', connector, {}, personal),
}

const browserConnector = '/me/connectors/browser'
export const browserConnectorApi = {
  state: (signal: AbortSignal) => get<BrowserConnectorState>(browserConnector, { ...personal, signal }),
  pair: () => post<{ token: string; expires_at: string }>(browserConnector + '/binding', {}, personal),
  disconnect: () => request<void>('DELETE', browserConnector, undefined, personal),
  page: (command: BrowserPageCommand, shareId?: string | null) =>
    post<BrowserPageOutput>(browserConnector + '/page' + (shareId ? '?' + new URLSearchParams({ share_id: shareId }) : ''), command, personal),
}

export const projectNotificationApi = {
  get: (id: string, signal: AbortSignal) =>
    get<ProjectNotificationPreferences>(`/projects/${id}/notification-preferences`, { signal }),
  set: (id: string, wechat: boolean) =>
    request<ProjectNotificationPreferences>('PUT', `/projects/${id}/notification-preferences`, { wechat }),
}
