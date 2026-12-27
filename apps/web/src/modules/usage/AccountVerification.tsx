import { isAccountVerificationUrl } from '@rainver/protocol'
import { ExternalLink } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { openSafeHttpUrl } from '../../lib/safeHttpUrl'

/** An account Google holds back until its owner verifies it: what that means and, for those who may see it, the way there. */
export default function AccountVerification({ url }: { url?: string }) {
  const { t } = useAppTranslation()
  const link = url && isAccountVerificationUrl(url) ? url : null
  return <div className="space-y-2 text-xs">
    <p className="break-words text-muted-foreground">{t(link ? 'subscription_usage.verification_help' : 'subscription_usage.verification_no_link')}</p>
    {link && <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal" onClick={() => openSafeHttpUrl(link)}>
      <ExternalLink className="size-4 shrink-0" />{t('subscription_usage.verify_with_google')}
    </Button>}
  </div>
}
