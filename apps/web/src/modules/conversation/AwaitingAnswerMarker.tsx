import { CircleHelp } from 'lucide-react'
import { useAppTranslation } from '../../i18n'

/**
 * Under a reply that is a question for the person (`awaiting_answer`): the
 * runtime asked mid-turn, the turn ended on it, and the answer is the next
 * message. Done, not blocked — nothing is held open waiting for it.
 */
export function AwaitingAnswerMarker() {
  const { t } = useAppTranslation()
  return (
    <span className="mt-1 flex w-fit items-center gap-1.5 text-xs text-muted-foreground">
      <CircleHelp className="size-3" /> {t('conversation_ui.turn.awaiting_answer')}
    </span>
  )
}
