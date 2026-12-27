import { cn } from '../../lib/utils'

/** One of a few, all in view. */
export function ReaderChoice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string }>; onChange: (value: T) => void }) {
  return <fieldset className="space-y-1.5">
    <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
    <div className="flex flex-wrap gap-1">
      {options.map(option => <button key={option.value} type="button" aria-pressed={value === option.value}
        className={cn('min-h-9 rounded-md border px-2.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring',
          value === option.value ? 'border-primary bg-primary/12 text-foreground' : 'border-border text-muted-foreground hover:bg-accent')}
        onClick={() => onChange(option.value)}>{option.label}</button>)}
    </div>
  </fieldset>
}
