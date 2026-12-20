/** A check interval in the largest whole unit, localized ("2 hours", "2小时"). */
export function intervalText(seconds: number, locale: string): string {
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]
  const [unit, size] = units.find(([, size]) => seconds % size === 0) ?? ['minute', 60]
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(Math.round(seconds / size))
}
