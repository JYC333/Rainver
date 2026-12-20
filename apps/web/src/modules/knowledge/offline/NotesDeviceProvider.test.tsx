import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { completeDeviceAssets, forgetDevice, notesAssetsReady, saveDevice, selectDevice, trustDevice, type TrustedNotesDevice } from './device'
import { NotesDeviceProvider, useNotesDevice } from './NotesDeviceProvider'
import { NotesStorageError, storageFailure } from './storageFailure'

// The engine, service worker and SQLite run in the Chromium suites. This
// covers which person sees a failure and what Retry does with it.
type Report = (error: unknown) => void
const { engines, opening, auth } = vi.hoisted(() => ({
  engines: [] as { scope: { account: string }; fail?: Report; resume: ReturnType<typeof vi.fn>; current: boolean }[],
  opening: { error: undefined as unknown },
  auth: { currentUser: null as { id: string } | null, isLoading: false },
}))
vi.mock('../../../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('./engine', () => ({
  refreshBlockedWorker: async () => {},
  OfflineNotes: class {
    current = true
    fail?: Report
    resume = vi.fn(async () => {})
    constructor(public scope: { account: string }) { engines.push(this) }
    async ids() { if (opening.error) throw opening.error; return [] }
    start(fail: Report) { this.fail = fail }
    close() { this.current = false }
  },
}))
vi.mock('./device', async original => ({
  ...await original<typeof import('./device')>(),
  offlinePlatformSupported: () => true, notesAssetsReady: vi.fn(), warmNotesAssets: vi.fn(),
  completeDeviceAssets: vi.fn(), forgetDevice: vi.fn(), trustDevice: vi.fn(),
}))

let session: NonNullable<ReturnType<typeof useNotesDevice>>
function Probe() { session = useNotesDevice()!; return null }
const ui = () => <NotesDeviceProvider><Probe /></NotesDeviceProvider>
const device = (account: string, changes: Partial<TrustedNotesDevice> = {}): TrustedNotesDevice =>
  ({ account, space: 's', instance: 'device-' + account, ready: true, ...changes })
const shown = () => session.error === undefined ? undefined : storageFailure(session.error)
async function signInAs(view: ReturnType<typeof render>, account: string | null) {
  await act(async () => {
    auth.currentUser = account ? { id: account } : null
    selectDevice(account)
    view.rerender(ui())
  })
}
async function open(account: string | null) {
  auth.currentUser = account ? { id: account } : null
  const view = render(ui())
  await waitFor(() => expect(session.runtime).toBeDefined())
  return view
}

beforeEach(() => {
  engines.length = 0
  opening.error = undefined
  vi.mocked(notesAssetsReady).mockResolvedValue(true)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
})
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.resetAllMocks() })

it('never shows one account the failure of another, even one that arrives late', async () => {
  saveDevice(device('a'))
  saveDevice(device('b'))
  selectDevice('a')
  const view = await open('a')
  act(() => engines[0]!.fail!(new NotesStorageError('quota')))
  expect(shown()).toBe('quota')

  await signInAs(view, 'b')
  await waitFor(() => expect(session.runtime?.instance).toBe('device-b'))
  expect(shown()).toBeUndefined()
  act(() => engines[0]!.fail!(new NotesStorageError('startup')))
  expect(shown()).toBeUndefined()

  await signInAs(view, 'a')
  await waitFor(() => expect(session.runtime?.instance).toBe('device-a'))
  expect(shown()).toBeUndefined()
})

it('drops a failure to trust this device when the person signs out before it arrives', async () => {
  let refuse!: Report
  vi.mocked(trustDevice).mockReturnValue(new Promise((_resolve, reject) => { refuse = reject }))
  auth.currentUser = { id: 'a' }
  const view = render(ui())
  act(() => { void session.enable('s') })
  await signInAs(view, null)
  await act(async () => refuse(new DOMException('', 'QuotaExceededError')))
  expect(shown()).toBeUndefined()

  await signInAs(view, 'a')
  expect(shown()).toBeUndefined()
  vi.mocked(trustDevice).mockRejectedValue({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })
  await act(() => session.enable('s'))
  expect(shown()).toBe('quota')
  await signInAs(view, null)
  expect(shown()).toBeUndefined()
})

it('clears a device failure once its trust is removed and keeps a failed removal visible', async () => {
  saveDevice(device('a'))
  selectDevice('a')
  await open('a')
  act(() => engines[0]!.fail!(new NotesStorageError('quota')))
  vi.mocked(forgetDevice).mockImplementationOnce(async () => {
    saveDevice(device('a', { ready: false, revoking: true }))
    throw new NotesStorageError('startup')
  })
  await act(() => session.disable())
  expect(shown()).toBe('startup')
  vi.mocked(forgetDevice).mockImplementationOnce(async () => {
    localStorage.clear()
    window.dispatchEvent(new Event('rainver:personal-notes-device-changed'))
  })
  await act(() => session.disable())
  expect(session.device).toBeUndefined()
  expect(shown()).toBeUndefined()
})

it.each([
  ['offline', 'a', false],
  ['signed out', null, true],
] as const)('checks storage on Retry while %s and keeps the open store', async (_state, account, online) => {
  saveDevice(device('a'))
  selectDevice('a')
  const view = await open('a')
  if (account === null) await act(async () => { auth.currentUser = null; view.rerender(ui()) })
  await waitFor(() => expect(session.runtime).toBeDefined())
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  const engine = engines.at(-1)!
  const { revision } = session.runtime!
  engine.resume.mockRejectedValueOnce(new NotesStorageError('quota'))
  await act(async () => session.retry())
  expect(shown()).toBe('quota')

  await act(async () => session.retry())
  expect(shown()).toBeUndefined()
  expect(engine.resume).toHaveBeenCalledTimes(2)
  expect(session.runtime!.engine).toBe(engine)
  // The open views read again from the recovered store.
  expect(session.runtime!.revision).toBeGreaterThan(revision)
})

it('opens another store on Retry when the first one never started', async () => {
  saveDevice(device('a', { assetsPending: true, ready: false }))
  selectDevice('a')
  opening.error = new NotesStorageError('startup')
  vi.mocked(completeDeviceAssets).mockRejectedValueOnce(new NotesStorageError('quota'))
  auth.currentUser = { id: 'a' }
  render(ui())
  await waitFor(() => expect(shown()).toBe('quota'))
  opening.error = undefined
  await act(async () => session.retry())
  await waitFor(() => expect(session.runtime).toBeDefined())
  expect(shown()).toBeUndefined()
  expect(engines).toHaveLength(2)
  expect(engines[0]!.current).toBe(false)
})
