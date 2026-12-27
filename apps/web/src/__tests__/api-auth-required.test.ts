import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, artifactsApi, authApi, notesApi } from '../api/client'
import { request } from '../api/transport'
import { beginPendingLogout, clearSessionResidue } from '../lib/sessionResidue'

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function listenForCheck() {
  const heard = vi.fn()
  window.addEventListener('auth:check', heard)
  return { heard, stop: () => window.removeEventListener('auth:check', heard) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('artifact downloads belong to the requesting session', () => {
  /** The addresses the browser was told to download. */
  function captureDownloads() {
    const started: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { started.push(this.getAttribute('href')!) })
    return started
  }

  it('does not start a download that is allowed only after cookie logout', async () => {
    clearSessionResidue()
    const started = captureDownloads()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async () => { await pending; return new Response(null) }))
    const outcome = artifactsApi.export('artifact-1').catch(error => error)
    clearSessionResidue()
    release()
    expect(await outcome).toMatchObject({ name: 'AbortError' })
    expect(started).toEqual([])
  })

  it('asks whether a file may be saved, and leaves its bytes to the browser', async () => {
    const started = captureDownloads(), fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null))
    vi.stubGlobal('fetch', fetch)
    await artifactsApi.export('artifact-1', { project_id: 'p1', project_folder_id: undefined }, { spaceId: 's 1' })
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([['/api/v1/artifacts/artifact-1/export?project_id=p1', 'HEAD']])
    expect(started).toEqual(['/api/v1/artifacts/artifact-1/export?project_id=p1&space_id=s%201'])
    expect(document.querySelector('a[download]')).toBeNull()
  })

  it.each([403, 404])('preserves a download refusal status (%s) without starting it', async status => {
    const started = captureDownloads()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ message: 'Not accessible' }, status)))
    await expect(artifactsApi.export('artifact-1')).rejects.toMatchObject({ name: 'ApiRequestError', status })
    expect(started).toEqual([])
  })
})

describe('a 401 from the API', () => {
  it('does not send a password sign-in until pending sign-out succeeds', async () => {
    beginPendingLogout()
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse({ user: { id: 'new-user' } }, 200))
    vi.stubGlobal('fetch', fetch)
    const credentials = { email: 'new@example.test', password: 'password', rememberMe: false }
    await expect(authApi.passwordLogin(credentials)).rejects.toMatchObject({ code: 'logout_pending' })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/auth/logout'])
    await expect(authApi.passwordLogin(credentials)).resolves.toEqual({ user: { id: 'new-user' } })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/auth/logout', '/api/v1/auth/logout', '/api/v1/auth/sign-in/email',
    ])
  })

  it('requests verification when an endpoint reports a missing session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 'authentication_required', message: 'Authentication required' }, 401)))
    const { heard, stop } = listenForCheck()
    try {
      await expect(notesApi.get('note-1')).rejects.toBeInstanceOf(ApiRequestError)
      expect(heard).toHaveBeenCalledTimes(1)
    } finally {
      stop()
    }
  })

  it('leaves the session alone when only the authentication step failed', async () => {
    // A mistyped password at re-authentication: the session is still valid.
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 'operation_unavailable', message: 'The authentication operation could not be completed' }, 401)))
    const { heard, stop } = listenForCheck()
    try {
      await expect(authApi.reauth('wrong password')).rejects.toMatchObject({ status: 401, code: 'operation_unavailable' })
      expect(heard).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('leaves any existing session alone when password sign-in is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 'invalid_credentials', message: 'Invalid email or password' }, 401)))
    const { heard, stop } = listenForCheck()
    try {
      await expect(authApi.passwordLogin({ email: 'owner@example.test', password: 'incorrect', rememberMe: false }))
        .rejects.toMatchObject({ status: 401, code: 'invalid_credentials' })
      expect(heard).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })
})

describe('HTTP error responses', () => {
  it.each([
    ['Gateway timed out', 'text/plain', 'Gateway timed out'],
    ['<html>Gateway timed out</html>', 'text/html', '504 Gateway Timeout'],
    ['', 'text/plain', '504 Gateway Timeout'],
  ])('formats a gateway response with body %j', async (body, contentType, message) => {
    vi.stubGlobal('fetch', async () => new Response(body, {
      status: 504,
      statusText: 'Gateway Timeout',
      headers: { 'Content-Type': contentType, 'X-Request-Id': 'proxy-id' },
    }))
    await expect(request('GET', '/test')).rejects.toMatchObject({
      message: `${message} (request id: proxy-id)`,
      requestId: 'proxy-id',
    })
  })

  it.each([
    [{ request_id: 'body-id', message: 'Refused', code: 'refusal' }, 'body-id'],
    [{ request_id: 'body-id', error: { request_id: 'operation-id', message: 'Refused', code: 'refusal' } }, 'operation-id'],
  ])('preserves error correlation and payload for %j', async (body, requestId) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), {
      status: 409,
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'proxy-id' },
    }))
    await expect(request('GET', '/test')).rejects.toMatchObject({
      status: 409,
      code: 'refusal',
      message: `Refused (request id: ${requestId})`,
      payload: body,
      requestId,
    })
  })
})
