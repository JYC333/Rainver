import { useEffect, useId, useRef, useState } from 'react'
import { KeyRound, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { authApi, providersApi, type ModelProviderOut, type ProviderPresetOut, type ProviderVendorOut } from '../../api/client'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { useSpace } from '../../contexts/SpaceContext'
import { useAuth } from '../../contexts/AuthContext'
import { errMsg } from '../../lib/utils'
import type { SpaceWithMembership } from '../../types/api'
import AddProviderForm from './components/AddProviderForm'
import ProviderCard from './components/ProviderCard'
import ManagedSubscriptionsPanel from './components/ManagedSubscriptionsPanel'
import SubscriptionQuotaPolicyCard from './components/SubscriptionQuotaPolicyCard'
import type { AddProviderMode } from './types'
import SpaceModelSourceCard from './SpaceModelSourceCard'

export default function ModelProvidersPage() {
  const { activeSpaceId, activeSpaceName } = useSpace()
  return <ScopedModelProvidersPage key={activeSpaceId} {...{ activeSpaceId, activeSpaceName }} />
}

function ScopedModelProvidersPage({ activeSpaceId, activeSpaceName }: {
  activeSpaceId: string | null
  activeSpaceName: string | null
}) {
  const { currentUser } = useAuth()
  const [configs, setConfigs] = useState<ModelProviderOut[]>([])
  const [spaces, setSpaces] = useState<SpaceWithMembership[]>([])
  const [presets, setPresets] = useState<ProviderPresetOut[]>([])
  const [presetError, setPresetError] = useState<string | null>(null)
  const [vendors, setVendors] = useState<ProviderVendorOut[]>([])
  const [loading, setLoading] = useState(true)
  // "Could not read my role" is not "not permitted". Do not downgrade a
  // Space owner to the read-only branch on a transient failure. The control
  // they own would disappear.
  const [spaceRolesUnknown, setSpaceRolesUnknown] = useState(false)
  const [newProviderId, setNewProviderId] = useState<string | null>(null)
  const [addingMode, setAddingMode] = useState<AddProviderMode | null>(null)
  const loadRequestId = useRef(0)
  const headingId = useId()
  const ownedConfigs = configs.filter(config => config.manageable !== false)
  const grantedConfigs = configs.filter(config => config.manageable === false)

  useEffect(() => {
    const requestId = ++loadRequestId.current
    void loadAll(requestId)
    return () => {
      if (loadRequestId.current === requestId) loadRequestId.current += 1
    }
  }, [activeSpaceId])

  async function loadAll(requestId: number) {
    setLoading(true)
    setConfigs([])
    setNewProviderId(null)
    setAddingMode(null)
    setPresetError(null)
    setSpaces([])
    setPresets([])
    setVendors([])
    try {
      if (!activeSpaceId) {
        setConfigs([])
        setSpaces([])
        setPresets([])
        setVendors([])
        return
      }
      const [providers, nextSpaces, nextVendors] = await Promise.all([
        providersApi.list(),
        authApi.mySpaces().then(spaces => {
          if (loadRequestId.current === requestId) setSpaceRolesUnknown(false)
          return spaces
        }).catch(() => {
          if (loadRequestId.current === requestId) setSpaceRolesUnknown(true)
          return [] as SpaceWithMembership[]
        }),
        providersApi.vendors().catch(error => {
          if (loadRequestId.current === requestId) {
            toast.error(`Provider catalog unavailable: ${errMsg(error)}`)
          }
          return [] as ProviderVendorOut[]
        }),
        loadPresets(requestId),
      ])
      if (loadRequestId.current !== requestId) return
      setConfigs(providers)
      setSpaces(nextSpaces)
      setVendors(nextVendors)
    } catch (error) {
      if (loadRequestId.current === requestId) toast.error(errMsg(error))
    } finally {
      if (loadRequestId.current === requestId) setLoading(false)
    }
  }

  async function loadPresets(requestId: number) {
    setPresetError(null)
    try {
      const catalog = await providersApi.presets()
      if (loadRequestId.current === requestId) setPresets(catalog)
    } catch (error) {
      if (loadRequestId.current === requestId) setPresetError(errMsg(error))
    }
  }

  async function rereadProviders() {
    const requestId = loadRequestId.current
    try {
      const providers = await providersApi.list()
      if (loadRequestId.current === requestId) setConfigs(providers)
    } catch (error) {
      if (loadRequestId.current === requestId) toast.error(errMsg(error))
    }
  }

  async function deleteProvider(id: string) {
    await providersApi.delete(id)
    setConfigs(previous => previous.filter(config => config.id !== id))
    toast.success('Provider disabled')
  }

  function addProvider(provider: ModelProviderOut) {
    setConfigs(previous => {
      const next = provider.is_default ? previous.map(config => ({ ...config, is_default: false })) : previous
      // One already listed keeps its place, so an account does not move when its quota is read.
      return next.some(config => config.id === provider.id)
        ? next.map(config => config.id === provider.id ? provider : config)
        : [provider, ...next]
    })
  }

  function patchProvider(updated: ModelProviderOut) {
    setConfigs(previous => previous.map(config => config.id === updated.id ? updated : config))
  }

  const activeSpaceRole = spaces.find(space => space.id === activeSpaceId)?.role
  // With the role unknown the control is offered and the server's 403 is the
  // answer; only a known, insufficient role renders the read-only line.
  const canChangeRuntimeDefault = spaceRolesUnknown || activeSpaceRole === 'owner' || activeSpaceRole === 'admin'

  return (
    <div className="p-6 space-y-6 max-w-2xl" id={headingId}>
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <KeyRound className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Model Providers</h1>
          <p className="text-sm text-muted-foreground">Configure chat, embedding, rerank, and runtime-compatible endpoints.</p>
          <p className="text-xs text-muted-foreground">Viewing: {activeSpaceName ?? activeSpaceId ?? 'No operational space selected'}</p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12 text-muted-foreground">
          <Loader2 className="size-5 animate-spin mr-2" /> Loading...
        </div>
      ) : (
        <div className="space-y-4">
          {presetError !== null && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
              <span>Provider presets could not be loaded: {presetError}</span>
              <Button size="sm" variant="outline" onClick={() => void loadPresets(loadRequestId.current)}>Retry presets</Button>
            </div>
          )}
          <AddProviderForm
            onAdded={provider => { setNewProviderId(provider.id); addProvider(provider) }}
            canCreate={Boolean(activeSpaceId && vendors.length)}
            mode={addingMode}
            setMode={setAddingMode}
            presets={presets}
            vendors={vendors}
          />
          {!addingMode && activeSpaceId && (
            <SpaceModelSourceCard canChange={canChangeRuntimeDefault} services={configs} onProviderAdded={addProvider} />
          )}
          {!addingMode && (
            <ManagedSubscriptionsPanel
              providers={configs}
              isInstanceAdmin={Boolean(currentUser?.is_instance_admin)}
              onChanged={addProvider}
              onDisconnected={addProvider}
              onInterrupted={() => void rereadProviders()}
            />
          )}
          {!addingMode && activeSpaceId && <SubscriptionQuotaPolicyCard canEdit={canChangeRuntimeDefault} />}
          {!addingMode && (configs.length === 0 ? (
            <Card>
              <p className="text-sm text-muted-foreground p-4">
                {activeSpaceId
                  ? 'No model providers configured. Add chat, embedding, or rerank providers.'
                  : 'Select an operational space to configure providers.'}
              </p>
            </Card>
          ) : (
            <div className="space-y-5">
              {ownedConfigs.length > 0 && (
                <section className="space-y-3">
                  <h2 className="text-sm font-medium">Owned by me</h2>
                  {ownedConfigs.map(config => (
                    <ProviderCard
                      key={config.id}
                      config={config}
                      initialEditing={config.id === newProviderId}
                      onDelete={deleteProvider}
                      onTest={id => providersApi.test(id)}
                      onPatched={patchProvider}
                      spaces={spaces}
                      vendors={vendors}
                    />
                  ))}
                </section>
              )}
              {grantedConfigs.length > 0 && (
                <section className="space-y-3">
                  <h2 className="text-sm font-medium">Usable in this space</h2>
                  {grantedConfigs.map(config => (
                    <ProviderCard
                      key={config.id}
                      config={config}
                      onDelete={deleteProvider}
                      onTest={id => providersApi.test(id)}
                      onPatched={patchProvider}
                      spaces={spaces}
                      vendors={vendors}
                    />
                  ))}
                </section>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
