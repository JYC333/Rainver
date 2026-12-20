import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { networkProfilesApi } from '../../api/client'
import type { NetworkProfileOut } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { Select } from '../../components/ui/select'

export default function NetworkProfileSelector({
  value,
  onChange,
  ariaLabel,
  disabled = false,
  className = '',
  spaceId,
}: {
  value: string | null | undefined
  onChange: (value: string | null) => void
  ariaLabel: string
  disabled?: boolean
  className?: string
  /** Another Space than the one on screen. */
  spaceId?: string
}) {
  const { t } = useAppTranslation()
  const [profiles, setProfiles] = useState<NetworkProfileOut[]>([])
  const [loading, setLoading] = useState(true)

  async function load() {
    setLoading(true)
    try {
      setProfiles(await (spaceId ? networkProfilesApi.list({ spaceId }) : networkProfilesApi.list()))
    } catch {
      setProfiles([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [spaceId])

  const options = [
    { value: '', label: t('management_ui.network_profiles.direct') },
    ...profiles.map(profile => ({
      value: profile.id,
      label: profile.enabled ? profile.name : t('management_ui.network_profiles.name_disabled', { name: profile.name }),
      disabled: !profile.enabled,
    })),
  ]
  if (value && !options.some(option => option.value === value)) {
    options.push({
      value,
      label: t(loading ? 'management_ui.network_profiles.loading' : 'management_ui.network_profiles.unavailable'),
      disabled: true,
    })
  }

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <Select
        overlay
        ariaLabel={ariaLabel}
        options={options}
        value={value ?? ''}
        onChange={next => onChange(next || null)}
        disabled={disabled || loading}
        className="min-w-0 flex-1"
      />
      <button
        type="button"
        className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-border text-muted-foreground hover:text-foreground disabled:opacity-50"
        onClick={load}
        disabled={disabled || loading}
        title={t('management_ui.network_profiles.refresh')}
      >
        <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
      </button>
    </div>
  )
}
