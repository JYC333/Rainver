import { useEffect, useId, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react'
import { codeOfReturnPage, isOfficialLoginPrompt, looksLikeLoginAddress, loopbackLoginOf, loopbackReturnPath, normalizeLoginCode, type GuidedLoginFlow, type GuidedLoginOutcome, type GuidedLoginPrompt } from '@rainver/protocol'
import { hostsApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { useAppTranslation } from '../../i18n'
import { openSafeHttpUrl } from '../../lib/safeHttpUrl'
import { errMsg } from '../../lib/utils'
import { SpaceLink } from '../../core/spaceNav'
import { newAgentWithRuntimePath } from './hostLinks'

type End = { outcome: GuidedLoginOutcome | 'disconnected'; detail: string | null }

/**
 * Codex, Claude Code and Antigravity sign-in with buttons. The vendor's program runs on
 * the Host and keeps the credential there; this shows its official page, a
 * code to copy or the one code to bring back, and how it ended. Leaving
 * cancels the attempt. The terminal login stays one press away.
 *
 * Nothing here can tell whether this browser runs on that Host: `localhost` in
 * the address bar may be a tunnel. So the way that works from anywhere comes
 * first, and the person chooses the Host's own browser.
 */
export default function GuidedLoginPanel({ hostId, hostName, runtimeKey, runtimeName, installation, onDone, onUseTerminal }: {
  hostId: string
  hostName: string
  runtimeKey: string
  runtimeName: string
  installation: string
  onDone: (loggedIn: boolean | null) => void
  onUseTerminal: () => void
}) {
  const { t } = useAppTranslation()
  const fieldId = useId()
  const [attempt, setAttempt] = useState<{ number: number; flow: GuidedLoginFlow }>({ number: 1, flow: 'device_code' })
  const [prompt, setPrompt] = useState<GuidedLoginPrompt | null>(null)
  const [end, setEnd] = useState<End | null>(null)
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null)
  const [answer, setAnswer] = useState('')
  const [sent, setSent] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const stream = useRef<AbortController | null>(null)
  const done = useRef(onDone)
  done.current = onDone
  const text = useRef(t)
  text.current = t

  useEffect(() => {
    const controller = new AbortController()
    stream.current = controller
    const live = () => stream.current === controller && !controller.signal.aborted
    void (async () => {
      try {
        for await (const event of hostsApi.loginStream(hostId, runtimeKey, installation, { kind: 'guided', flow: attempt.flow }, controller.signal)) {
          if (!live()) return
          if (event.type === 'prompt') {
            // The Host and the server already accept only official pages; a link from anywhere else is not offered here either.
            if (!isOfficialLoginPrompt(runtimeKey, event.prompt)) {
              controller.abort()
              setEnd({ outcome: 'unavailable', detail: null })
              return
            }
            setPrompt(event.prompt)
            // What was sent did not finish the login, which still waits: hand the field back.
            if (event.prompt.kind === 'authorize' && event.prompt.problem) {
              setSent(false)
              const addressNotCode = event.prompt.problem === 'address_mismatch' && event.prompt.loopback_url === null
              setProblem(text.current(`guided_login.problem_${addressNotCode ? 'address_not_code' : event.prompt.problem}`, { host: hostName }))
            }
          }
          if (event.type === 'error') { setEnd({ outcome: 'disconnected', detail: null }); return }
          if (event.type === 'exit') {
            // The program always says how it ended; an end without that is the Host going away.
            setEnd({ outcome: event.outcome ?? 'disconnected', detail: event.detail ?? null })
            done.current(event.logged_in)
            return
          }
        }
        if (live()) setEnd({ outcome: 'disconnected', detail: null })
      } catch (caught) {
        if (live()) setEnd({ outcome: 'disconnected', detail: errMsg(caught) })
      }
    })()
    return () => controller.abort()
  }, [hostId, hostName, runtimeKey, installation, attempt])

  function start(flow: GuidedLoginFlow) {
    setPrompt(null); setEnd(null); setCopied(null); setAnswer(''); setSent(false); setProblem(null)
    setAttempt(current => ({ number: current.number + 1, flow }))
  }

  function cancel() {
    // Closing the stream is what ends the program on the Host. It may have stored a login just before,
    // so this says only that the attempt stopped and has the copy's state read again.
    stream.current?.abort()
    setEnd({ outcome: 'cancelled', detail: null })
    done.current(null)
  }

  async function copyCode(code: string) {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(code)
      setCopied('copied')
    } catch {
      setCopied('failed')
    }
  }

  /** An address goes only where this sign-in returns to and a code only to the program; neither is ever sent as the other. */
  function finish(accepts_code: boolean) {
    // The last page of this very sign-in may be brought back whole; the code in it is what counts.
    const returned = codePage && codeOfReturnPage(runtimeKey, codePage, answer)
    if (!returned && (!accepts_code || looksLikeLoginAddress(answer))) {
      // Judged here by the rule the Host applies, so another address never leaves this page.
      const waiting = loopback && loopbackLoginOf(loopback)
      if (!waiting || !loopbackReturnPath(waiting, answer)) { setProblem(t(waiting ? 'guided_login.problem_address_mismatch' : 'guided_login.problem_address_not_code', names)); return }
      void submit(() => hostsApi.loginCallback(hostId, runtimeKey, installation, answer.trim()))
      return
    }
    const code = returned || normalizeLoginCode(answer)
    if (!code) { setProblem(t('guided_login.problem_code_invalid')); return }
    void submit(() => hostsApi.loginInput(hostId, runtimeKey, installation, code))
  }

  async function submit(send: () => Promise<unknown>) {
    setProblem(null)
    setSent(true)
    try {
      await send()
      setAnswer('')
    } catch (caught) {
      setSent(false)
      setProblem(errMsg(caught))
    }
  }

  const names = { host: hostName, runtime: runtimeName }
  const loopback = prompt?.kind === 'authorize' ? prompt.loopback_url : null
  const codePage = prompt?.kind === 'authorize' ? prompt.url : null
  const localFirst = loopback !== null && codePage === null
  const external = (url: string, label: string, primary: boolean) => (
    <Button type="button" variant={primary ? 'default' : 'outline'} className="h-auto min-h-9 whitespace-normal" onClick={() => openSafeHttpUrl(url)}>
      <ExternalLink className="size-4 shrink-0" />{label}
    </Button>
  )

  if (end) {
    const ok = end.outcome === 'completed'
    return (
      <div className="space-y-4 text-sm" data-testid="guided-login" data-outcome={end.outcome}>
        <div role={ok ? 'status' : 'alert'} className="space-y-1">
          <p className={ok ? 'font-medium text-success' : 'font-medium'}>{t(`guided_login.outcome_${end.outcome}`, names)}</p>
          <p className="text-muted-foreground">{t(end.outcome === 'unsupported' && runtimeKey === 'codex_cli' && attempt.flow === 'device_code' ? 'guided_login.next_unsupported_device' : `guided_login.next_${end.outcome}`, names)}</p>
          {end.detail && <p className="break-words text-xs text-muted-foreground">{t('guided_login.vendor_said', { detail: end.detail })}</p>}
        </div>
        {ok && (
          <Button asChild>
            <SpaceLink to={newAgentWithRuntimePath({ host_id: hostId, runtime_key: runtimeKey, installation })}>{t('new_agent.from_host')}</SpaceLink>
          </Button>
        )}
        {!ok && (
          <div className="flex flex-wrap gap-2">
            {end.outcome !== 'unsupported' && <Button type="button" onClick={() => start(attempt.flow)}>{t('guided_login.retry')}</Button>}
            {runtimeKey === 'codex_cli' && attempt.flow === 'device_code' && (
              <Button type="button" variant="outline" className="h-auto min-h-9 whitespace-normal text-left" onClick={() => start('browser')}>{t('guided_login.use_browser', names)}</Button>
            )}
            <Button type="button" variant={end.outcome === 'unsupported' ? 'default' : 'ghost'} onClick={onUseTerminal}>{t('guided_login.use_terminal')}</Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-4 text-sm" data-testid="guided-login">
      {!prompt && <p role="status" className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('guided_login.starting', names)}</p>}

      {prompt?.kind === 'device_code' && (
        <section className="space-y-3">
          <p>{t('guided_login.device_intro', names)}</p>
          <p className="flex flex-wrap items-center gap-2">
            <code className="select-all rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-lg font-semibold tracking-wider" data-testid="guided-login-code">{prompt.user_code}</code>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copyCode(prompt.user_code)}>
              {copied === 'copied' ? <Check className="size-4" /> : <Copy className="size-4" />}{t(copied === 'copied' ? 'guided_login.copied' : 'guided_login.copy')}
            </Button>
          </p>
          <Button type="button" className="h-auto min-h-9 whitespace-normal" onClick={() => { void copyCode(prompt.user_code); openSafeHttpUrl(prompt.url) }}>
            <ExternalLink className="size-4 shrink-0" />{t('guided_login.copy_and_open', names)}
          </Button>
          {copied === 'failed' && <p role="status" className="text-muted-foreground">{t('guided_login.copy_failed')}</p>}
        </section>
      )}

      {prompt?.kind === 'authorize' && (
        <section className="space-y-4">
          {loopback && localFirst && (
            <div className="space-y-2">
              <p>{t('guided_login.local_intro', names)}</p>
              {external(loopback, t('guided_login.open_local', names), true)}
            </div>
          )}
          {codePage && (
            <div className="space-y-2">
              <p>{t(localFirst ? 'guided_login.code_elsewhere' : 'guided_login.code_intro', names)}</p>
              {external(codePage, t('guided_login.open_official', names), !localFirst)}
            </div>
          )}
          {(prompt.accepts_code || prompt.loopback_port !== null) && (
            <form className="space-y-2" onSubmit={event => {
              event.preventDefault()
              finish(prompt.accepts_code)
            }}>
              <label htmlFor={fieldId} className="block font-medium">{t(!prompt.accepts_code ? 'guided_login.address_label' : loopback ? 'guided_login.either_label' : 'guided_login.code_label')}</label>
              {loopback && <p className="text-muted-foreground">{t(prompt.accepts_code ? 'guided_login.either_help' : 'guided_login.address_help', names)}</p>}
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input id={fieldId} className="min-w-0 flex-1 font-mono" autoComplete="off" spellCheck={false} value={answer} disabled={sent}
                  onChange={event => { setAnswer(event.target.value); setProblem(null) }} />
                <Button type="submit" variant="outline" disabled={sent || !answer.trim()}>{t('guided_login.submit')}</Button>
              </div>
            </form>
          )}
          {loopback && !localFirst && (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-muted-foreground">{t('guided_login.local_option', names)}</p>
              {external(loopback, t('guided_login.open_local', names), false)}
            </div>
          )}
        </section>
      )}

      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      {prompt && (
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="size-4 shrink-0 animate-spin" />{t(sent ? 'guided_login.checking' : 'guided_login.waiting', names)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" variant="outline" onClick={cancel}>{t('guided_login.cancel')}</Button>
        {runtimeKey === 'codex_cli' && prompt && (
          <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 whitespace-normal text-left" onClick={() => start(prompt.kind === 'device_code' ? 'browser' : 'device_code')}>
            {t(prompt.kind === 'device_code' ? 'guided_login.use_browser' : 'guided_login.use_device_code', names)}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onUseTerminal}>{t('guided_login.use_terminal')}</Button>
      </div>
    </div>
  )
}
