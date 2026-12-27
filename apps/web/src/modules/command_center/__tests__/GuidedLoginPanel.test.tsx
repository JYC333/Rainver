import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { GuidedLoginProblem } from '@rainver/protocol'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hostsApi, type HostLoginTarget, type RuntimeLoginEvent } from '../../../api/client'
import GuidedLoginPanel from '../GuidedLoginPanel'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1' }) }))
vi.mock('../../../api/client', async importOriginal => {
  const original = await importOriginal<typeof import('../../../api/client')>()
  return { ...original, hostsApi: { ...original.hostsApi, loginStream: vi.fn(), loginInput: vi.fn(async () => null), loginCallback: vi.fn(async () => null) } }
})

const DEVICE: RuntimeLoginEvent = { type: 'prompt', prompt: { kind: 'device_code', url: 'https://auth.openai.com/codex/device', user_code: 'WXYZ-12345' } }
const CLAUDE: RuntimeLoginEvent = { type: 'prompt', prompt: { kind: 'authorize', url: 'https://claude.com/cai/oauth/authorize?code=true', accepts_code: true, loopback_url: 'https://claude.com/cai/oauth/authorize?local=1', loopback_port: 4100 } }

const returning = (redirect: string, problem?: GuidedLoginProblem): RuntimeLoginEvent => ({ type: 'prompt', prompt: {
  kind: 'authorize', url: null, accepts_code: false, loopback_port: 1455, ...(problem && { problem }),
  loopback_url: `https://auth.openai.com/oauth/authorize?state=S&redirect_uri=${encodeURIComponent(redirect)}`,
} })

/** Each attempt's events, sent by the test; the stream ends when the panel closes it. */
function hostStream() {
  const attempts: Array<{ target: HostLoginTarget | null | undefined; signal: AbortSignal; send: (event: RuntimeLoginEvent) => void }> = []
  vi.mocked(hostsApi.loginStream).mockImplementation(async function* (_host, _runtime, _installation, target, signal) {
    const queue: RuntimeLoginEvent[] = []
    let wake = () => {}
    attempts.push({ target, signal: signal!, send: event => { queue.push(event); wake() } })
    signal!.addEventListener('abort', () => wake())
    while (!signal!.aborted) {
      const event = queue.shift()
      if (event) { yield event; if (event.type === 'exit') return } else await new Promise<void>(resolve => { wake = resolve })
    }
  })
  return attempts
}

function panel(runtimeKey: string, props: Partial<Parameters<typeof GuidedLoginPanel>[0]> = {}) {
  const onDone = vi.fn(); const onUseTerminal = vi.fn()
  render(<MemoryRouter><GuidedLoginPanel hostId="h1" hostName="Studio" runtimeKey={runtimeKey} runtimeName="Codex CLI" installation="own" onDone={onDone} onUseTerminal={onUseTerminal} {...props} /></MemoryRouter>)
  return { onDone, onUseTerminal }
}

describe('GuidedLoginPanel', () => {
  const opened = vi.fn()
  beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('open', opened) })

  it('copies the device code and opens the official page in one press, then reports the confirmed login', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    const { onDone } = panel('codex_cli')
    expect(attempts[0].target).toEqual({ kind: 'guided', flow: 'device_code' })
    attempts[0].send(DEVICE)
    await user.click(await screen.findByRole('button', { name: 'Copy code and open the official page' }))
    expect(await navigator.clipboard.readText()).toBe('WXYZ-12345')
    expect(opened).toHaveBeenCalledWith('https://auth.openai.com/codex/device', '_blank', 'noopener,noreferrer')
    attempts[0].send({ type: 'exit', exit_code: 0, logged_in: true, outcome: 'completed', detail: null })
    expect(await screen.findByText('Signed in to Codex CLI.')).toBeInTheDocument()
    expect(onDone).toHaveBeenCalledWith(true)
    // What comes next: the copy just signed in, taken to the create page.
    expect(screen.getByRole('link', { name: 'New Agent with this' })).toHaveAttribute('href', '/spaces/space-1/agents/new?host=h1&runtime=codex_cli&installation=own')
  })

  it('takes the code of an Antigravity sign-in from the address of its last page, and from no other address', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('acp_antigravity_acp')
    attempts[0].send({ type: 'prompt', prompt: { kind: 'authorize', accepts_code: true, loopback_url: null, loopback_port: null,
      url: `https://accounts.google.com/o/oauth2/auth?state=S&redirect_uri=${encodeURIComponent('https://antigravity.google/oauth-callback')}` } })
    const field = await screen.findByLabelText('Code from the official page')
    await user.type(field, 'https://antigravity.google/oauth-callback?state=OTHER&code=4%2Fabc')
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That is an address')
    expect(hostsApi.loginInput).not.toHaveBeenCalled()
    await user.clear(field)
    await user.type(field, 'https://antigravity.google/oauth-callback?state=S&code=4%2Fabc')
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    await waitFor(() => expect(hostsApi.loginInput).toHaveBeenCalledWith('h1', 'acp_antigravity_acp', 'own', '4/abc'))
  })

  it('sends the Claude code once and offers the Host\'s own browser as the no-code way', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('claude_code')
    attempts[0].send(CLAUDE)
    await user.click(await screen.findByRole('button', { name: 'Sign in with the browser on Studio' }))
    expect(opened).toHaveBeenLastCalledWith('https://claude.com/cai/oauth/authorize?local=1', '_blank', 'noopener,noreferrer')
    const field = screen.getByLabelText('Code or return address')
    await user.type(field, 'two words')
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That is not the whole code.')
    expect(hostsApi.loginInput).not.toHaveBeenCalled()
    await user.clear(field)
    await user.type(field, ' abcd#state ')
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    await waitFor(() => expect(hostsApi.loginInput).toHaveBeenCalledWith('h1', 'claude_code', 'own', 'abcd#state'))
    // The code does not stay on screen and cannot be sent twice.
    expect(field).toHaveValue('')
    expect(field).toBeDisabled()
    // Claude could not read it and asks again: the field comes back with the reason, once.
    const shown = CLAUDE.type === 'prompt' && CLAUDE.prompt.kind === 'authorize' ? CLAUDE.prompt : null
    attempts[0].send({ type: 'prompt', prompt: { ...shown!, problem: 'code_invalid' } })
    await waitFor(() => expect(field).toBeEnabled())
    expect(screen.getByRole('alert')).toHaveTextContent('That is not the whole code.')
    await user.type(field, 'efgh#state')
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    await waitFor(() => expect(hostsApi.loginInput).toHaveBeenLastCalledWith('h1', 'claude_code', 'own', 'efgh#state'))
  })

  it('sends a pasted return address as an address and never as the code', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('claude_code')
    const redirect = 'http://localhost:4100/callback'
    const both = { kind: 'authorize' as const, url: 'https://claude.ai/oauth/authorize?z-synthetic0000', accepts_code: true, loopback_port: 4100,
      loopback_url: `https://claude.com/cai/oauth/authorize?state=S&redirect_uri=${encodeURIComponent(redirect)}` }
    attempts[0].send({ type: 'prompt', prompt: both })
    const field = await screen.findByLabelText('Code or return address')
    const enter = async (value: string) => { await user.click(field); await user.clear(field); await user.paste(value); await user.click(screen.getByRole('button', { name: 'Finish sign-in' })) }
    for (const wrong of [`${redirect}?code=c&state=OTHER`, 'https://platform.claude.com/oauth/code/callback?code=c&state=S', 'localhost:4100/callback?code=c&state=S']) {
      await enter(wrong)
      expect(await screen.findByRole('alert')).toHaveTextContent('That is not the return address of this sign-in')
    }
    expect(hostsApi.loginCallback).not.toHaveBeenCalled()
    await enter(`${redirect}?code=c&state=S`)
    await waitFor(() => expect(hostsApi.loginCallback).toHaveBeenCalledWith('h1', 'claude_code', 'own', `${redirect}?code=c&state=S`))
    expect(hostsApi.loginInput).not.toHaveBeenCalled()
  })

  it('asks for the code when an address is pasted and only a code can finish it', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('claude_code')
    attempts[0].send({ type: 'prompt', prompt: { kind: 'authorize', url: 'https://claude.ai/oauth/authorize?z-synthetic0000', accepts_code: true, loopback_url: null, loopback_port: null } })
    await user.type(await screen.findByLabelText('Code from the official page'), 'http://localhost:4100/callback?code=c')
    await user.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That is an address, not the code.')
    expect(hostsApi.loginInput).not.toHaveBeenCalled()
    expect(hostsApi.loginCallback).not.toHaveBeenCalled()
  })

  it('takes an end without an outcome for a lost Host, not a wrong code', async () => {
    const attempts = hostStream()
    panel('claude_code')
    attempts[0].send({ type: 'exit', exit_code: -1, logged_in: null })
    expect(await screen.findByText('The connection to Studio ended.')).toBeInTheDocument()
  })

  it('never takes a browser on localhost for one on the Host: the device code comes first', async () => {
    expect(window.location.hostname).toBe('localhost')
    const attempts = hostStream()
    panel('codex_cli')
    expect(attempts[0].target).toEqual({ kind: 'guided', flow: 'device_code' })
    attempts[0].send(DEVICE)
    expect(await screen.findByRole('button', { name: 'This browser runs on Studio: sign in without a code' })).toBeInTheDocument()
    expect(attempts).toHaveLength(1)
  })

  it.each(['127.0.0.1', '[::1]', 'localhost'])('hands over only this sign-in\'s return address at %s, and can try again after it failed', async (host) => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('codex_cli')
    attempts[0].send(DEVICE)
    await user.click(await screen.findByRole('button', { name: 'This browser runs on Studio: sign in without a code' }))
    await waitFor(() => expect(attempts).toHaveLength(2))
    const redirect = `http://${host}:1455/auth/callback`
    attempts[1].send(returning(redirect))
    const field = await screen.findByLabelText(/Return address/)
    const finish = screen.getByRole('button', { name: 'Finish sign-in' })
    for (const wrong of [`http://${host}:9/auth/callback?code=c&state=S`, `${redirect}?code=c&state=OTHER`, `http://${host === 'localhost' ? '127.0.0.1' : 'localhost'}:1455/auth/callback?code=c&state=S`, 'nonsense']) {
      await user.click(field); await user.clear(field); await user.paste(wrong); await user.click(finish)
      expect(await screen.findByRole('alert')).toHaveTextContent('That is not the return address of this sign-in')
      expect(field).toBeEnabled()
    }
    expect(hostsApi.loginCallback).not.toHaveBeenCalled()
    for (const [problem, said] of [['address_refused', /did not accept that address/], ['address_unreachable', /could not be reached/]] as const) {
      await user.click(field); await user.clear(field); await user.paste(`${redirect}?code=c&state=S`); await user.click(finish)
      await waitFor(() => expect(field).toBeDisabled())
      attempts[1].send(returning(redirect, problem))
      expect(await screen.findByRole('alert')).toHaveTextContent(said)
      expect(field).toBeEnabled()
    }
    expect(hostsApi.loginCallback).toHaveBeenCalledTimes(2)
  })

  it('offers a version without device codes the Host\'s own browser, by the person\'s choice only', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('codex_cli')
    attempts[0].send({ type: 'exit', exit_code: 1, logged_in: null, outcome: 'unsupported', detail: null })
    expect(await screen.findByText(/It has no device code/)).toBeInTheDocument()
    expect(attempts).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'This browser runs on Studio: sign in without a code' }))
    await waitFor(() => expect(attempts[1].target).toEqual({ kind: 'guided', flow: 'browser' }))
  })

  it.each([
    ['denied', 'The sign-in was refused.'], ['timed_out', 'The sign-in took too long.'],
    ['not_verified', 'The official login finished, but Studio could not confirm it.'], ['unavailable', 'The official login could not start.'],
  ] as const)('explains %s and starts a fresh attempt on retry', async (outcome, text) => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    panel('codex_cli')
    attempts[0].send({ type: 'exit', exit_code: 1, logged_in: null, outcome, detail: null })
    expect(await screen.findByText(text)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(attempts).toHaveLength(2))
    attempts[1].send(DEVICE)
    expect(await screen.findByTestId('guided-login-code')).toHaveTextContent('WXYZ-12345')
  })

  it('cancels the program on the Host, and falls back to the terminal for an old version', async () => {
    const user = userEvent.setup({ delay: null })
    const attempts = hostStream()
    const { onDone, onUseTerminal } = panel('codex_cli')
    attempts[0].send(DEVICE)
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(attempts[0].signal.aborted).toBe(true)
    // The Host may already hold the login: nothing is claimed about it, and its state is read again.
    expect(screen.getByText(/this copy may be signed in/)).toBeInTheDocument()
    expect(onDone).toHaveBeenCalledWith(null)
    await user.click(screen.getByRole('button', { name: 'This browser runs on Studio: sign in without a code' }))
    await waitFor(() => expect(attempts[1].target).toEqual({ kind: 'guided', flow: 'browser' }))
    attempts[1].send({ type: 'exit', exit_code: 1, logged_in: null, outcome: 'unsupported', detail: null })
    expect(await screen.findByText('This version of Codex CLI cannot sign in here.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Use the terminal' }))
    expect(onUseTerminal).toHaveBeenCalled()
  })

  it('never offers a link outside the vendor\'s own site', async () => {
    const attempts = hostStream()
    panel('codex_cli')
    attempts[0].send({ type: 'prompt', prompt: { kind: 'device_code', url: 'https://login.example.test/', user_code: 'EVIL-00000' } })
    expect(await screen.findByText('The official login could not start.')).toBeInTheDocument()
    expect(screen.queryByText('EVIL-00000')).toBeNull()
    expect(attempts[0].signal.aborted).toBe(true)
  })
})
