import { Sparkles } from 'lucide-react'
import { useAppTranslation } from '../../i18n'

/** On words that a model wrote on the author's request, for as long as they are kept. */
export function AiGenerated() {
  const { t } = useAppTranslation()
  return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Sparkles aria-hidden className="size-3" />{t('reading.aiGenerated')}</span>
}
