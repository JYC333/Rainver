import {useAppTranslation} from '../../i18n'
/** Context beside the existing scan action; the Source itself shows the outcome. */
export function SourceDispatchNotice(){
 const {t}=useAppTranslation()
 return <p className="text-sm text-muted-foreground" data-testid="source-dispatch-notice">{t('sources_ui.dispatch.queued_help')}</p>
}
