import { useEffect, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { GmailConnectionsCard } from '../sources/gmail/GmailConnectionsCard'
import { GmailMonitorsCard } from '../sources/gmail/GmailMonitorsCard'
import { gmailConnectorLink } from '../sources/gmail/navigation'

export function GmailConnectorSection() {
  const { t } = useAppTranslation()
  const { preferredSpaceId, spaces, userId } = useSpace()
  const [params, setParams] = useSearchParams()
  const { hash } = useLocation()
  const [accountRevision, setAccountRevision] = useState(0)
  const [rulesRevision, setRulesRevision] = useState(0)
  const requested = params.get('gmailSpace')
  const selected = spaces.find(space => space.id === requested) ?? spaces.find(space => space.id === preferredSpaceId)
  const showRules = params.has('gmailSpace')

  useEffect(() => {
    if (hash === '#gmail') document.getElementById('gmail')?.scrollIntoView()
  }, [hash])

  return <section id="gmail" className="space-y-4">
    <GmailConnectionsCard key={userId} revision={accountRevision} onChange={() => setRulesRevision(previous => previous + 1)} />
    {selected && (showRules ? <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm">{t('gmail_ui.connector.rules_space')}</span>
        <Select ariaLabel={t('gmail_ui.connector.rules_space')} value={selected.id} onChange={spaceId => {
          const next = new URLSearchParams(params); next.set('gmailSpace', spaceId); setParams(next)
        }} options={spaces.map(space => ({ value: space.id, label: space.name }))} />
        <Button variant="outline" size="sm" asChild><Link to="/connectors#gmail">{t('gmail_ui.connector.hide_rules')}</Link></Button>
      </div>
      <GmailConnectionsCard key={`${userId}:${selected.id}`} spaceId={selected.id} revision={rulesRevision} onChange={() => setAccountRevision(previous => previous + 1)} />
      <GmailMonitorsCard key={`${userId}:${selected.id}:${rulesRevision}`} spaceId={selected.id} />
    </> : <Button variant="outline" size="sm" asChild>
      <Link to={gmailConnectorLink(selected.id)}>{t('gmail_ui.connector.open_rules')}</Link>
    </Button>)}
  </section>
}
