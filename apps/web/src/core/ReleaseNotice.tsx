import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpCircle } from 'lucide-react'
import { Button } from '../components/ui/button'
import { useAppTranslation } from '../i18n'
import { currentBuild, reloadLatestBuild, requiresAppUpdate, type ServedAppBuild } from '../modules/settings/appVersion'
import { watchAppBuild } from '../modules/settings/watchAppBuild'

const ReleaseContext = createContext<ServedAppBuild | null>(null)
const deferredBuilds = new Set<string>()
const deferKey = (id: string) => `rainver:web-update-later:${id}`

function wasDeferred(id: string) {
  try { return deferredBuilds.has(id) || sessionStorage.getItem(deferKey(id)) === '1' }
  catch { return deferredBuilds.has(id) }
}

export function ReleaseProvider({ children }: { children: ReactNode }) {
  const [build, setBuild] = useState<ServedAppBuild | null>(null)
  useEffect(() => {
    if (!import.meta.env.PROD) return
    return watchAppBuild(latest => setBuild(latest.id === currentBuild.id ? null : latest))
  }, [])
  return <ReleaseContext.Provider value={build}>{children}</ReleaseContext.Provider>
}

export function ReleaseNotice({ publicPage = false }: { publicPage?: boolean }) {
  const build = useContext(ReleaseContext)
  if (!build) return null
  return <ReleaseBanner key={build.id} build={build} publicPage={publicPage} />
}

function ReleaseBanner({ build, publicPage }: { build: ServedAppBuild; publicPage: boolean }) {
  const { t } = useAppTranslation()
  const [deferred, setDeferred] = useState(() => wasDeferred(build.id))
  const [status, setStatus] = useState<'idle' | 'updating' | 'kept' | 'error'>('idle')
  const banner = useRef<HTMLDivElement>(null)
  const action = useRef<HTMLButtonElement>(null)
  const reopen = useRef<HTMLButtonElement>(null)
  const updating = status === 'updating'
  const required = requiresAppUpdate(currentBuild, build)
  const compact = deferred && !required && !updating

  // Fixed mobile conversation chrome shares the space reserved by this
  // in-flow banner, including wrapped labels at narrow widths.
  useLayoutEffect(() => {
    const node = banner.current
    const shell = node?.closest<HTMLElement>('.app-safe-shell')
    if (!node || !shell || typeof ResizeObserver === 'undefined') return
    const resize = () => shell.style.setProperty('--app-release-height', `${node.offsetHeight}px`)
    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(node)
    return () => { observer.disconnect(); shell.style.removeProperty('--app-release-height') }
  }, [])

  function later() {
    deferredBuilds.add(build.id)
    try { sessionStorage.setItem(deferKey(build.id), '1') } catch { /* The current document still remembers. */ }
    setDeferred(true)
    setStatus('idle')
    requestAnimationFrame(() => reopen.current?.focus())
  }

  async function update() {
    setStatus('updating')
    try { await reloadLatestBuild(build.id); setStatus('kept') }
    catch { setStatus('error') }
  }

  return (
    <div ref={banner} data-web-release className={`${publicPage ? 'sticky top-0 pt-[var(--app-safe-top)]' : 'relative'} z-10 shrink-0 border-b border-border bg-card px-3 sm:px-4`}>
      {compact ? (
        <div className="flex justify-end py-0.5">
          <Button ref={reopen} variant="ghost" size="sm" className="min-h-10 sm:min-h-0" onClick={() => {
            setDeferred(false)
            requestAnimationFrame(() => action.current?.focus())
          }}>
            <ArrowUpCircle aria-hidden="true" className="size-4" />
            {t('app_version.reopen_release')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5">
          <div className="min-w-0 flex-1 basis-44" role="status">
            <p className="flex items-center gap-2 text-sm font-medium">
              <ArrowUpCircle aria-hidden="true" className="size-4 shrink-0 text-primary" />
              {t(required ? 'app_version.required_release' : 'app_version.new_release')}
            </p>
            {(status !== 'idle' || required) && (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(status === 'idle' ? 'app_version.required_release_hint' : `app_version.${status}`)}
              </p>
            )}
          </div>
          <div className="ml-auto flex gap-1">
            <Button ref={action} size="sm" className="min-h-10 sm:min-h-0" disabled={updating} onClick={() => void update()}>{t('app_version.apply_release')}</Button>
            {!required && <Button variant="ghost" size="sm" className="min-h-10 sm:min-h-0" disabled={updating} onClick={later}>{t('app_version.later')}</Button>}
          </div>
        </div>
      )}
    </div>
  )
}
