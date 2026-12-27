import { installationText } from '../../lib/installationText'
import { API_PLAN_USAGE_LINK_VENDORS, type ApiPlanUsageCliCopy, type ApiPlanUsageProvider } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { Select } from '../../components/ui/select'
import { SpaceLink } from '../../core/spaceNav'
import { copyKey } from './copyKey'

const UNLINKED = ''
const UNAVAILABLE = '__unavailable'
export const linkable = (provider: ApiPlanUsageProvider) => (API_PLAN_USAGE_LINK_VENDORS as readonly string[]).includes(provider.vendor)

/**
 * Explicit link, rebind and unlink of a CLI copy's billing source. A choice
 * only records which of the person's plan connections the copy bills to; it
 * asks no vendor or Host. The parent panel owns the write and its lifecycle
 * (`onChoose`): one write at a time, the list read again after it, and every
 * other list read held back while it runs.
 */
export function CliPlanLinks({ copies, items, disabled, saving, failed, onChoose }: {
  copies: ApiPlanUsageCliCopy[]; items: ApiPlanUsageProvider[]; disabled: boolean
  saving: string | null; failed: string | null; onChoose: (copy: ApiPlanUsageCliCopy, providerId: string | null) => void
}) {
  const { t } = useAppTranslation()
  if (!copies.length) return null
  const plans = items.filter(linkable)
  function choose(copy: ApiPlanUsageCliCopy, value: string) {
    if (disabled || value === UNAVAILABLE || (value === (copy.provider_id ?? UNLINKED) && copy.state !== 'unavailable')) return
    onChoose(copy, value === UNLINKED ? null : value)
  }
  return <Card aria-labelledby="cli-plan-links-title">
    <CardTitle id="cli-plan-links-title" className="text-sm normal-case tracking-normal">{t('cli_plan_links.title')}</CardTitle>
    <p className="mt-1 text-xs text-muted-foreground">{t('cli_plan_links.description')}</p>
    {!plans.length && <div className="mt-3 space-y-2" role="note">
      <p className="text-sm">{t('cli_plan_links.setup')}</p>
      <Button asChild size="sm" variant="outline"><SpaceLink to="/providers">{t('api_plan_usage.manage')}</SpaceLink></Button>
    </div>}
    <ul className="mt-3 space-y-3">{copies.map(copy => {
      const key = copyKey(copy)
      const value = copy.state === 'linked' ? copy.provider_id! : copy.state === 'unavailable' ? UNAVAILABLE : UNLINKED
      const options = [
        { value: UNLINKED, label: t('cli_plan_links.none') },
        ...(copy.state === 'unavailable' ? [{ value: UNAVAILABLE, label: t('cli_plan_links.unavailable_option'), disabled: true }] : []),
        ...plans.map(plan => ({ value: plan.provider_id, label: plan.name })),
      ]
      return <li key={key} className="flex flex-col gap-2 text-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="break-words [overflow-wrap:anywhere]">{copy.host_name} · {copy.runtime_name} · {installationText(copy.installation, copy.account_label)}</p>
          {copy.state === 'unavailable' && <p className="text-xs text-destructive">{t('cli_plan_links.unavailable')}</p>}
          {saving === key && <p role="status" className="text-xs text-muted-foreground">{t('cli_plan_links.saving')}</p>}
          {failed === key && <p role="alert" className="text-xs text-destructive">{t('cli_plan_links.failed')}</p>}
        </div>
        <Select className="w-full sm:w-56" size="sm" options={options} value={value}
          disabled={disabled || (!plans.length && copy.state === 'unlinked')}
          ariaLabel={t('cli_plan_links.choose', { copy: `${copy.host_name} · ${copy.runtime_name} · ${installationText(copy.installation, copy.account_label)}` })}
          onChange={next => choose(copy, next)} />
      </li>
    })}</ul>
  </Card>
}
