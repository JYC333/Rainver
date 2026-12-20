import { useState, useEffect, useCallback, useRef, type ComponentType } from 'react'
import type { DiaryApi, DiaryEntry, DiaryReflection, DiaryWebHost } from './host'
import { saveDiaryEntry } from './saveQueue'
import { diaryMessages, formatDiaryDate, type DiaryMessages } from './messages'

export type { DiaryApi, DiaryEntry, DiaryReflection, DiaryWebHost } from './host'

// The person's own calendar day: a UTC date is yesterday or tomorrow for
// hours of every day away from UTC, and the header shows the local date.
function todayDate(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

// ── Entry Editor ──────────────────────────────────────────────────────────────

function EntryEditor({
  api,
  date,
  initial,
  onSaved,
  text: messages,
}: {
  api: DiaryApi
  date: string
  initial: string
  onSaved: (entry: DiaryEntry) => void
  text: DiaryMessages
}) {
  const [content, setContent] = useState(initial)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRef = useRef(initial)
  const saveContextRef = useRef(api.saveContextKey?.() ?? '')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const save = useCallback(async (text: string) => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    setSaving(true)
    setError(null)
    try {
      const result = await saveDiaryEntry(api, date, text, saveContextRef.current)
      if (!mountedRef.current) return
      onSaved(result.entry)
      setSaved(latestRef.current === text)
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : messages.save_failed)
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }, [api, date, onSaved, messages])

  const handleChange = (text: string) => {
    setContent(text)
    latestRef.current = text
    setSaved(false)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void save(text)
    }, 1500)
  }

  // Leaving the day (another date, or back to today) unmounts the editor; a
  // pending autosave is sent rather than dropped with its timer.
  useEffect(() => () => {
    if (!timerRef.current) return
    clearTimeout(timerRef.current)
    timerRef.current = null
    void saveDiaryEntry(api, date, latestRef.current, saveContextRef.current).catch(() => {/* the editor is gone */})
  }, [api, date])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <textarea
        value={content}
        onChange={(e) => handleChange(e.target.value)}
        placeholder={messages.placeholder}
        style={{
          width: '100%', minHeight: 200, padding: '12px 14px',
          borderRadius: 'var(--radius)', border: '1px solid var(--border)', fontSize: 15,
          background: 'var(--input)', lineHeight: 1.75, resize: 'vertical', fontFamily: 'inherit',
          boxSizing: 'border-box',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13 }}>
        {saving && <span style={{ color: 'var(--muted-foreground)' }}>{messages.saving}</span>}
        {saved && !saving && <span style={{ color: 'var(--success)' }}>{messages.saved}</span>}
        {error && <span style={{ color: 'var(--destructive)' }}>{error}</span>}
        {!saving && !saved && !error && content.length > 0 && (
          <span style={{ color: 'var(--muted-foreground)' }}>{messages.autosave_hint}</span>
        )}
        <div style={{ flex: 1 }} />
        <button
          onClick={() => void save(content)}
          disabled={saving}
          style={{
            padding: '6px 16px', borderRadius: 'var(--radius-md)', border: 'none',
            background: 'var(--primary)', color: 'var(--primary-foreground)', cursor: 'pointer',
            fontSize: 13, fontWeight: 500, opacity: saving ? 0.6 : 1,
          }}
        >
          {messages.save_now}
        </button>
      </div>
    </div>
  )
}

// ── On-This-Day Panel ─────────────────────────────────────────────────────────

function OnThisDay({ api, date, currentEntryId, text, locale }: { api: DiaryApi; date: string; currentEntryId?: string; text: DiaryMessages; locale: string }) {
  const [entries, setEntries] = useState<DiaryEntry[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    api.onThisDay(date)
      .then((r) => { setEntries(r.entries.filter((e) => e.id !== currentEntryId)); setLoading(false) })
      .catch(() => setLoading(false))
  }, [api, date, currentEntryId])

  if (loading || entries.length === 0) return null

  return (
    <div style={{ marginTop: 28 }}>
      <h3 style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted-foreground)', marginBottom: 12, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {text.on_this_day}
      </h3>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {entries.map((e) => (
          <div key={e.id} style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflowX: 'auto', padding: '14px 16px', background: 'var(--muted)' }}>
            <div style={{ fontSize: 12, color: 'var(--muted-foreground)', marginBottom: 6, fontWeight: 500 }}>{formatDiaryDate(e.entry_date, locale)}</div>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--foreground)', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
              {e.content.length > 300 ? e.content.slice(0, 300) + '…' : e.content}
            </p>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Reflections ───────────────────────────────────────────────────────────────

function Reflections({ api, date, text }: { api: DiaryApi; date: string; text: DiaryMessages }) {
  const [reflections, setReflections] = useState<DiaryReflection[]>([])

  useEffect(() => {
    api.reflections(date)
      .then((r) => setReflections(r.reflections))
      .catch(() => {/* ignore */})
  }, [api, date])

  if (reflections.length === 0) return null

  return (
    <div style={{ marginTop: 20 }}>
      <h3 style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted-foreground)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        {text.reflections}
      </h3>
      {reflections.map((r) => (
        <div key={r.id} style={{ fontSize: 13, color: 'var(--foreground)', lineHeight: 1.6, whiteSpace: 'pre-wrap', padding: '10px 14px', background: 'var(--accent)', borderRadius: 'var(--radius-md)', marginBottom: 8 }}>
          {r.content}
        </div>
      ))}
    </div>
  )
}

// ── History Sidebar ───────────────────────────────────────────────────────────

function HistorySidebar({ api, selectedDate, onSelect, text, locale }: { api: DiaryApi; selectedDate: string; onSelect: (date: string) => void; text: DiaryMessages; locale: string }) {
  const [entries, setEntries] = useState<DiaryEntry[]>([])

  useEffect(() => {
    api.listEntries({ limit: 60 })
      .then((r) => setEntries(r.entries))
      .catch(() => {/* ignore */})
  }, [api])

  return (
    <div className="w-full max-h-36 shrink-0 overflow-y-auto rounded-lg bg-muted p-3 md:max-h-none md:w-44">
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted-foreground)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>{text.history}</div>
      {entries.length === 0 && <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>{text.no_entries}</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {entries.map((e) => (
          <button
            key={e.id}
            onClick={() => onSelect(e.entry_date)}
            style={{
              textAlign: 'left', padding: '5px 8px', borderRadius: 5, border: 'none',
              background: e.entry_date === selectedDate ? 'var(--accent)' : 'transparent',
              color: e.entry_date === selectedDate ? 'var(--accent-foreground)' : 'var(--foreground)',
              cursor: 'pointer', fontSize: 13,
              fontWeight: e.entry_date === selectedDate ? 600 : 400,
            }}
          >
            {formatDiaryDate(e.entry_date, locale, 'short')}
          </button>
        ))}
      </div>
    </div>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────

function DiaryPage({ host }: { host: DiaryWebHost }) {
  const { api, useLocale } = host
  const locale = useLocale()
  const text = diaryMessages(locale)
  const [selectedDate, setSelectedDate] = useState(todayDate())
  const [entry, setEntry] = useState<DiaryEntry | null>(null)
  const [loadingEntry, setLoadingEntry] = useState(true)
  const [entryError, setEntryError] = useState(false)
  const [readAttempt, setReadAttempt] = useState(0)

  // Read by date for today too: the server's "today" is its UTC day. A read
  // for a day no longer selected is dropped, or the editor would open on the
  // wrong day's text and save it over the selected one.
  useEffect(() => {
    let current = true
    setLoadingEntry(true)
    setEntryError(false)
    api.onThisDay(selectedDate)
      .then((r) => {
        if (!current) return
        setEntry(r.entries.find((e) => e.entry_date === selectedDate) ?? null)
        setLoadingEntry(false)
      })
      .catch(() => {
        if (!current) return
        setEntryError(true)
        setLoadingEntry(false)
      })
    return () => { current = false }
  }, [api, selectedDate, readAttempt])

  const handleSelect = (date: string) => {
    if (date === selectedDate) return
    setLoadingEntry(true)
    setSelectedDate(date)
    setEntry(null)
  }

  return (
    <div className="flex flex-col gap-5 md:flex-row" style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px' }}>
      <HistorySidebar api={api} selectedDate={selectedDate} onSelect={handleSelect} text={text} locale={locale} />

      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
          <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>{formatDiaryDate(selectedDate, locale)}</h1>
          {selectedDate !== todayDate() && (
            <button
              onClick={() => handleSelect(todayDate())}
              style={{ fontSize: 13, color: 'var(--primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
            >
              {text.to_today}
            </button>
          )}
        </div>

        {loadingEntry ? (
          <div style={{ color: 'var(--muted-foreground)', fontSize: 14 }}>{text.loading}</div>
        ) : entryError ? (
          <div role="alert">
            {text.entry_load_failed}{' '}
            <button type="button" onClick={() => setReadAttempt(attempt => attempt + 1)}>{text.retry}</button>
          </div>
        ) : (
          <EntryEditor
            key={selectedDate}
            api={api}
            date={selectedDate}
            initial={entry?.content ?? ''}
            onSaved={(saved) => setEntry(saved)}
            text={text}
          />
        )}

        {!loadingEntry && (
          <>
            <OnThisDay api={api} date={selectedDate} currentEntryId={entry?.id} text={text} locale={locale} />
            {entry && <Reflections api={api} date={selectedDate} text={text} />}
          </>
        )}
      </div>
    </div>
  )
}

export function createDiaryPage(host: DiaryWebHost): ComponentType {
  return function DiaryPageWithHost() {
    return <DiaryPage host={host} />
  }
}
