import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import { answers, batch, type AddPlace, type AddRow, type Decision } from './batch'

const encode = (decision: Decision | null) => decision ? 'use' in decision ? `${decision.kind}:${decision.use.kind}:${decision.use.id}` : decision.kind : ''

/** One answer that several files can take. A file it does not fit keeps its own. */
const FOR_ALL: Record<'use_existing' | 'new_version' | 'new_file' | 'skip', (row: AddRow) => Decision | undefined> = {
  use_existing: row => { const [match] = answers(row).use_existing; return match && { kind: 'use_existing', use: match.use } },
  new_version: row => { const [match] = answers(row).new_version; return match && { kind: 'new_version', use: match.use } },
  new_file: () => ({ kind: 'new_file' }),
  skip: () => ({ kind: 'skip' }),
}

/** Every file that is there already, or whose name is, answered in one step. */
export function DecideStep({ rows, place }: { rows: readonly AddRow[]; place: AddPlace }) {
  const { t } = useAppTranslation()
  const shared = (Object.keys(FOR_ALL) as (keyof typeof FOR_ALL)[]).filter(kind => rows.some(row => FOR_ALL[kind](row)))
  return <section className="space-y-4" aria-label={t('add_material.decide_title', { count: rows.length })}>
    <div className="space-y-1">
      <h3 className="text-sm font-semibold">{t('add_material.decide_title', { count: rows.length })}</h3>
      <p className="text-xs text-muted-foreground">{t('add_material.decide_help')}</p>
    </div>
    {rows.length > 1 && <div className="space-y-1"><p className="text-xs font-medium">{t('add_material.decide_all')}</p>
      <Select ariaLabel={t('add_material.decide_all')} value="" overlay wrapLabels wrapValue options={[{ value: '', label: t('add_material.decide_each') }, ...shared.map(kind => ({ value: kind, label: t(kind === 'new_version' ? 'add_material.new_version_all' : `add_material.${kind}`) }))]}
        onChange={value => { for (const row of rows) { const decision = value && FOR_ALL[value as keyof typeof FOR_ALL](row); if (decision) batch.decide(row.id, decision) } }} />
    </div>}
    <ul className="space-y-3">{rows.map(row => {
      const { matches, decision } = row, fitting = answers(row)
      const choices: { decision: Decision; label: string }[] = [
        ...fitting.use_existing.map(({ use }) => ({ decision: { kind: 'use_existing' as const, use }, label: t('add_material.use_existing') })),
        ...fitting.new_version.map(({ use, title }) => ({ decision: { kind: 'new_version' as const, use }, label: t('add_material.new_version', { title }) })),
        { decision: { kind: 'new_file' }, label: t('add_material.new_file') },
        { decision: { kind: 'skip' }, label: t('add_material.skip') },
      ]
      const chosen = encode(decision), replaced = decision?.kind === 'new_version' ? matches.find(match => match.use.kind === decision.use.kind && match.use.id === decision.use.id) : undefined
      const name = row.title.trim() || row.name
      return <li key={row.id} data-testid="decide-row" className="space-y-2 rounded-lg border border-border p-3">
        {decision?.kind === 'new_file'
          ? <Input className="max-md:h-[44px]" aria-label={t('add_material.title_of', { name: row.name })} value={row.title} maxLength={500} onChange={event => batch.rename(row.id, event.target.value)} />
          : <p className="break-words text-sm font-medium">{name}</p>}
        <p className="break-words text-xs text-muted-foreground">{t(`add_material.${matches[0]!.relation}`, { title: matches[0]!.title })}</p>
        <Select ariaLabel={t('add_material.decide_named', { name: row.name })} value={chosen} overlay wrapLabels wrapValue options={choices.map(choice => ({ value: encode(choice.decision), label: choice.label }))}
          onChange={value => { const choice = choices.find(each => encode(each.decision) === value); if (choice) batch.decide(row.id, choice.decision) }} />
        {replaced && replaced.uses.length > 1 && <p className="break-words text-xs">{t('add_material.version_places', { places: replaced.uses.map(use => use.title).join(' · ') })}</p>}
      </li>
    })}</ul>
    <div className="flex justify-end"><Button onClick={() => void batch.resolve(place)}>{t('add_material.apply')}</Button></div>
  </section>
}
