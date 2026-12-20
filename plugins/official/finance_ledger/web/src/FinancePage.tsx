import { useState, useEffect, useCallback, type ComponentType, type CSSProperties } from 'react'
import type {
  CreateFinanceAccountInput,
  FinanceAccount,
  FinanceApi,
  FinanceBalancePosition,
  FinanceBalanceScope,
  FinanceBook,
  FinanceCommodity,
  FinanceImportBatch,
  FinanceImportEntry,
  FinanceImportEntryStatus,
  FinanceImportResult,
  FinanceLedgerError,
  FinancePosting,
  FinanceTransaction,
  FinanceValidationError,
  FinanceWebHost,
} from './host'

export type {
  FinanceApi,
  FinanceBook,
  FinanceWebHost,
} from './host'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DECIMAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/

/** Default/reporting currency choices for a new book (Beancount operating_currency). */
const COMMON_CURRENCIES = ['USD', 'CNY', 'EUR', 'JPY', 'GBP', 'HKD', 'KRW', 'SGD', 'CAD', 'AUD', 'CHF']

/** The five Beancount account roots. */
const ACCOUNT_ROOTS = ['Assets', 'Liabilities', 'Equity', 'Income', 'Expenses'] as const

const COMMODITY_TYPES = ['currency', 'security', 'crypto', 'custom'] as const

/** Today in the user's own calendar, not UTC's: early morning east of Greenwich is not yesterday. */
function todayDate(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

// ── Shared styles (quiet operational UI) ─────────────────────────────────────

const panelStyle: CSSProperties = {
  border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflowX: 'auto', padding: '14px 16px', background: 'var(--card)',
}
const panelTitleStyle: CSSProperties = {
  fontSize: 11, fontWeight: 600, color: 'var(--muted-foreground)', textTransform: 'uppercase',
  letterSpacing: '0.05em', margin: '0 0 10px',
}
const tableStyle: CSSProperties = {
  width: '100%', borderCollapse: 'collapse', fontSize: 13,
}
const thStyle: CSSProperties = {
  textAlign: 'left', padding: '4px 8px', color: 'var(--muted-foreground)', fontWeight: 500,
  borderBottom: '1px solid var(--border)', fontSize: 12, whiteSpace: 'nowrap',
}
const tdStyle: CSSProperties = {
  padding: '5px 8px', borderBottom: '1px solid var(--border)', verticalAlign: 'top',
}
const monoStyle: CSSProperties = { fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' }
const inputStyle: CSSProperties = {
  padding: '5px 8px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border)', fontSize: 13,
  minWidth: 0, color: 'var(--foreground)', background: 'var(--input)', fontFamily: 'inherit', boxSizing: 'border-box',
}
// Override the inline variants only while disabled. The host supplies the disabled cursor.
const buttonStates = `
  [&_button:enabled]:cursor-pointer
  [&_button:disabled]:bg-muted! [&_button:disabled]:text-muted-foreground!
  [&_button:disabled]:border-border! [&_button:disabled]:border-dashed!
`
const buttonStyle: CSSProperties = {
  padding: '5px 12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border)', background: 'var(--card)',
  fontSize: 13, whiteSpace: 'nowrap',
}
const primaryButtonStyle: CSSProperties = {
  ...buttonStyle, background: 'var(--primary)', borderColor: 'var(--primary)', color: 'var(--primary-foreground)', fontWeight: 500,
}
const importButtonStyle: CSSProperties = {
  ...buttonStyle, background: 'var(--card)', color: 'var(--card-foreground)', borderColor: 'var(--border)',
}
const errorTextStyle: CSSProperties = { color: 'var(--destructive)', fontSize: 13 }

function statusBadge(status: string): CSSProperties {
  const colors: Record<string, [string, string]> = {
    posted: ['color-mix(in srgb, var(--success) 12%, var(--card))', 'var(--success)'],
    proposed: ['color-mix(in srgb, var(--warning) 12%, var(--card))', 'var(--warning)'],
    draft: ['var(--muted)', 'var(--muted-foreground)'],
    voided: ['color-mix(in srgb, var(--destructive) 12%, var(--card))', 'var(--destructive)'],
  }
  const [bg, fg] = colors[status] ?? ['var(--muted)', 'var(--muted-foreground)']
  return {
    background: bg, color: fg, borderRadius: 10, padding: '1px 8px',
    fontSize: 11, fontWeight: 600, display: 'inline-block',
  }
}

// ── Book toolbar ─────────────────────────────────────────────────────────────

function BookToolbar({
  books, activeBookId, onSelect, onCreate,
}: {
  books: FinanceBook[]
  activeBookId: string | null
  onSelect: (bookId: string) => void
  onCreate: (name: string, currency: string) => Promise<void>
}) {
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [currency, setCurrency] = useState('USD')
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!name.trim()) {
      setError('Book name is required')
      return
    }
    setError(null)
    try {
      await onCreate(name.trim(), currency)
      setCreating(false)
      setName('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create book')
    }
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>Finance Ledger</h1>
      {books.length > 0 && (
        <select
          aria-label="Select book"
          value={activeBookId ?? ''}
          onChange={(e) => onSelect(e.target.value)}
          style={{ ...inputStyle, minWidth: 160 }}
        >
          {books.map((book) => (
            <option key={book.id} value={book.id}>{book.name} ({book.operating_currency})</option>
          ))}
        </select>
      )}
      {!creating && (
        <button style={buttonStyle} onClick={() => setCreating(true)}>+ New book</button>
      )}
      {creating && (
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            aria-label="Book name"
            placeholder="Book name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={{ ...inputStyle, width: 150 }}
          />
          <select
            aria-label="Default currency"
            title="Default reporting currency — any commodity can still be booked"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            style={{ ...inputStyle, width: 78 }}
          >
            {COMMON_CURRENCIES.map((code) => (
              <option key={code} value={code}>{code}</option>
            ))}
          </select>
          <button style={primaryButtonStyle} onClick={() => void submit()}>Create</button>
          <button style={buttonStyle} onClick={() => { setCreating(false); setError(null) }}>Cancel</button>
          {error && <span style={errorTextStyle}>{error}</span>}
        </span>
      )}
    </div>
  )
}

// ── Accounts panel ───────────────────────────────────────────────────────────

const ACCOUNT_SEGMENT_RE = /^[A-Z0-9][A-Za-z0-9-]*$/

function AccountsPanel({
  accounts, commodities, bookCurrency, selectedAccountId, onSelect, onCreate,
}: {
  accounts: FinanceAccount[]
  commodities: FinanceCommodity[]
  bookCurrency: string
  selectedAccountId: string | null
  onSelect: (accountId: string | null) => void
  onCreate: (input: CreateFinanceAccountInput) => Promise<void>
}) {
  const [adding, setAdding] = useState(false)
  const [rootType, setRootType] = useState<string>(ACCOUNT_ROOTS[0])
  const [group, setGroup] = useState('')
  const [leaf, setLeaf] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [openedAt, setOpenedAt] = useState(todayDate())
  const [defaultCurrency, setDefaultCurrency] = useState(bookCurrency)
  const [owner, setOwner] = useState<'shared' | 'personal'>('shared')
  const [visibleToSpace, setVisibleToSpace] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const currencyOptions = [...new Set([bookCurrency, ...commodities.map((commodity) => commodity.symbol)])]

  const submit = async () => {
    if (!ACCOUNT_SEGMENT_RE.test(group.trim()) || !ACCOUNT_SEGMENT_RE.test(leaf.trim())) {
      setError('Group and name must start with a capital letter or digit (e.g. Bank / ICBC)')
      return
    }
    if (!DATE_RE.test(openedAt)) {
      setError('Open date must be YYYY-MM-DD')
      return
    }
    setError(null)
    try {
      await onCreate({
        root_type: rootType,
        group: group.trim(),
        leaf: leaf.trim(),
        display_name: displayName.trim() || undefined,
        opened_at: openedAt,
        default_currency: defaultCurrency,
        owner,
        visible_to_space: owner === 'personal' ? visibleToSpace : true,
      })
      setAdding(false)
      setGroup('')
      setLeaf('')
      setDisplayName('')
      setOwner('shared')
      setVisibleToSpace(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open account')
    }
  }

  return (
    <div style={panelStyle}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <h3 style={{ ...panelTitleStyle, flex: 1 }}>Accounts</h3>
        <button style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }} onClick={() => setAdding((v) => !v)}>
          {adding ? 'Cancel' : '+ Open'}
        </button>
      </div>
      {adding && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
          <select
            aria-label="Account type"
            value={rootType}
            onChange={(e) => setRootType(e.target.value)}
            style={inputStyle}
          >
            {ACCOUNT_ROOTS.map((root) => (
              <option key={root} value={root}>{root}</option>
            ))}
          </select>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              aria-label="Account group"
              placeholder="Bank"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              style={{ ...inputStyle, width: '50%' }}
            />
            <input
              aria-label="Account name"
              placeholder="ICBC"
              value={leaf}
              onChange={(e) => setLeaf(e.target.value)}
              style={{ ...inputStyle, width: '50%' }}
            />
          </div>
          <input
            aria-label="Display name"
            placeholder="Display name, e.g. 招商银行 (optional)"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            style={inputStyle}
          />
          <input
            aria-label="Opened at"
            value={openedAt}
            onChange={(e) => setOpenedAt(e.target.value)}
            style={inputStyle}
          />
          <select
            aria-label="Account default currency"
            title="Preselected when posting to this account — other commodities can still be booked"
            value={defaultCurrency}
            onChange={(e) => setDefaultCurrency(e.target.value)}
            style={inputStyle}
          >
            {currencyOptions.map((symbol) => (
              <option key={symbol} value={symbol}>{symbol}</option>
            ))}
          </select>
          <select
            aria-label="Account owner"
            value={owner}
            onChange={(e) => setOwner(e.target.value as 'shared' | 'personal')}
            style={inputStyle}
          >
            <option value="shared">Shared (whole space)</option>
            <option value="personal">Personal (mine)</option>
          </select>
          {owner === 'personal' && (
            <label style={{ fontSize: 12, color: 'var(--foreground)', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={visibleToSpace}
                onChange={(e) => setVisibleToSpace(e.target.checked)}
              />
              Visible to other space members
            </label>
          )}
          <button style={primaryButtonStyle} onClick={() => void submit()}>Open account</button>
          {error && <span style={errorTextStyle}>{error}</span>}
        </div>
      )}
      {accounts.length === 0 && <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>No accounts yet</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {accounts.map((account) => {
          const depth = account.name.split(':').length - 1
          const selected = account.id === selectedAccountId
          return (
            <button
              key={account.id}
              onClick={() => onSelect(selected ? null : account.id)}
              title={account.closed_at ? `Closed ${account.closed_at}` : `Opened ${account.opened_at}`}
              style={{
                textAlign: 'left', border: 'none', fontSize: 13,
                padding: '3px 6px', paddingLeft: 6 + depth * 12, borderRadius: 5,
                background: selected ? 'var(--accent)' : 'transparent',
                color: account.closed_at ? 'var(--muted-foreground)' : selected ? 'var(--accent-foreground)' : 'var(--foreground)',
                textDecoration: account.closed_at ? 'line-through' : 'none',
              }}
            >
              {account.display_name ?? account.name.split(':').pop()}
              <span style={{ color: 'var(--muted-foreground)', marginLeft: 6, fontSize: 11 }}>
                {account.display_name ? account.name : account.name.split(':')[0]}
              </span>
              {account.owner_user_id && (
                <span
                  title={account.visibility === 'private' ? 'Personal account, hidden from other members' : 'Personal account'}
                  style={{ marginLeft: 6, fontSize: 10, background: 'var(--accent)', color: 'var(--accent-foreground)', borderRadius: 'var(--radius)', padding: '0 6px', fontWeight: 600 }}
                >
                  {account.visibility === 'private' ? 'personal 🔒' : 'personal'}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ── Commodities panel ────────────────────────────────────────────────────────

function CommoditiesPanel({
  commodities, onCreate,
}: {
  commodities: FinanceCommodity[]
  onCreate: (symbol: string, commodityType: string) => Promise<void>
}) {
  const [symbol, setSymbol] = useState('')
  const [commodityType, setCommodityType] = useState<string>(COMMODITY_TYPES[0])
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    const cleaned = symbol.trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9_-]*$/.test(cleaned)) {
      setError('Symbol must look like USD or GOOG')
      return
    }
    setError(null)
    try {
      await onCreate(cleaned, commodityType)
      setSymbol('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add commodity')
    }
  }

  return (
    <div style={panelStyle}>
      <h3 style={panelTitleStyle}>Commodities</h3>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {commodities.length === 0 && <span style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>None yet</span>}
        {commodities.map((commodity) => (
          <span key={commodity.id} style={{ ...monoStyle, fontSize: 12, background: 'var(--muted)', borderRadius: 5, padding: '2px 8px' }}>
            {commodity.symbol}
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          aria-label="Commodity symbol"
          placeholder="USD"
          value={symbol}
          onChange={(e) => setSymbol(e.target.value)}
          style={{ ...inputStyle, width: 76 }}
        />
        <select
          aria-label="Commodity type"
          value={commodityType}
          onChange={(e) => setCommodityType(e.target.value)}
          style={inputStyle}
        >
          {COMMODITY_TYPES.map((type) => (
            <option key={type} value={type}>{type}</option>
          ))}
        </select>
        <button style={buttonStyle} onClick={() => void submit()}>Add</button>
      </div>
      {error && <div style={{ ...errorTextStyle, marginTop: 6 }}>{error}</div>}
    </div>
  )
}

// ── Transaction editor ───────────────────────────────────────────────────────

interface PostingRow {
  accountId: string
  amount: string
  commodity: string
}

const emptyPosting = (): PostingRow => ({ accountId: '', amount: '', commodity: '' })

export function validateTransactionForm(
  date: string,
  postings: PostingRow[],
): string | null {
  if (!DATE_RE.test(date)) return 'Date must be YYYY-MM-DD'
  const filled = postings.filter((posting) => posting.accountId !== '')
  if (filled.length < 2) return 'A transaction needs at least two postings'
  let blankAmounts = 0
  for (const posting of filled) {
    if (posting.amount.trim() === '') {
      blankAmounts += 1
      continue
    }
    if (!DECIMAL_RE.test(posting.amount.trim())) return `Invalid amount: ${posting.amount}`
    if (!/^[A-Z][A-Z0-9_-]*$/.test(posting.commodity.trim().toUpperCase())) {
      return 'Each amount needs a commodity like USD'
    }
  }
  if (blankAmounts > 1) return 'At most one posting may omit its amount (it will be interpolated)'
  return null
}

function TransactionEditor({
  accounts, commodities, defaultCurrency, onSubmit, onCancel,
}: {
  accounts: FinanceAccount[]
  commodities: FinanceCommodity[]
  defaultCurrency: string
  onSubmit: (input: {
    date: string
    payee: string | null
    narration: string | null
    postings: Array<{ account_id: string; amount: { number: string; commodity: string } | null }>
  }) => Promise<void>
  onCancel: () => void
}) {
  const [date, setDate] = useState(todayDate())
  const [payee, setPayee] = useState('')
  const [narration, setNarration] = useState('')
  const [postings, setPostings] = useState<PostingRow[]>([
    { ...emptyPosting(), commodity: defaultCurrency },
    { ...emptyPosting(), commodity: defaultCurrency },
  ])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const updatePosting = (index: number, patch: Partial<PostingRow>) => {
    setPostings((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  const submit = async () => {
    const validationError = validateTransactionForm(date, postings)
    if (validationError) {
      setError(validationError)
      return
    }
    setError(null)
    setSaving(true)
    try {
      await onSubmit({
        date,
        payee: payee.trim() || null,
        narration: narration.trim() || null,
        postings: postings
          .filter((posting) => posting.accountId !== '')
          .map((posting) => ({
            account_id: posting.accountId,
            amount: posting.amount.trim() === ''
              ? null
              : { number: posting.amount.trim(), commodity: posting.commodity.trim().toUpperCase() },
          })),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save transaction')
    } finally {
      setSaving(false)
    }
  }

  const openAccounts = accounts.filter((account) => !account.closed_at)
  const commodityOptions = [...new Set([
    defaultCurrency,
    ...commodities.map((commodity) => commodity.symbol),
    ...accounts.map((account) => account.default_commodity).filter((symbol): symbol is string => symbol !== null),
  ])]

  return (
    <div style={{ ...panelStyle, background: 'var(--muted)', borderColor: 'var(--primary)' }}>
      <h3 style={panelTitleStyle}>New transaction</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <input aria-label="Date" value={date} onChange={(e) => setDate(e.target.value)} style={{ ...inputStyle, width: 110 }} />
        <input aria-label="Payee" placeholder="Payee" value={payee} onChange={(e) => setPayee(e.target.value)} style={{ ...inputStyle, width: 160 }} />
        <input aria-label="Narration" placeholder="Narration" value={narration} onChange={(e) => setNarration(e.target.value)} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {postings.map((posting, index) => (
          <div key={index} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <select
              aria-label={`Posting ${index + 1} account`}
              value={posting.accountId}
              onChange={(e) => {
                const account = accounts.find((candidate) => candidate.id === e.target.value)
                updatePosting(index, {
                  accountId: e.target.value,
                  commodity: account?.default_commodity ?? posting.commodity,
                })
              }}
              style={{ ...inputStyle, flex: 1, minWidth: 180 }}
            >
              <option value="">— account —</option>
              {openAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.display_name ? `${account.display_name} (${account.name})` : account.name}
                </option>
              ))}
            </select>
            <input
              aria-label={`Posting ${index + 1} amount`}
              placeholder="amount (blank = auto)"
              value={posting.amount}
              onChange={(e) => updatePosting(index, { amount: e.target.value })}
              style={{ ...inputStyle, ...monoStyle, width: 140, textAlign: 'right' }}
            />
            <select
              aria-label={`Posting ${index + 1} commodity`}
              value={posting.commodity}
              onChange={(e) => updatePosting(index, { commodity: e.target.value })}
              style={{ ...inputStyle, ...monoStyle, width: 84 }}
            >
              {commodityOptions.map((symbol) => (
                <option key={symbol} value={symbol}>{symbol}</option>
              ))}
            </select>
            <button
              aria-label={`Remove posting ${index + 1}`}
              style={{ ...buttonStyle, padding: '3px 8px', color: 'var(--muted-foreground)' }}
              onClick={() => setPostings((rows) => rows.filter((_, i) => i !== index))}
              disabled={postings.length <= 2}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button style={buttonStyle} onClick={() => setPostings((rows) => [...rows, { ...emptyPosting(), commodity: defaultCurrency }])}>
          + Posting
        </button>
        <div style={{ flex: 1 }} />
        {error && <span style={errorTextStyle}>{error}</span>}
        <button style={buttonStyle} onClick={onCancel}>Cancel</button>
        <button style={primaryButtonStyle} disabled={saving} onClick={() => void submit()}>
          Post transaction
        </button>
      </div>
    </div>
  )
}

// ── Transactions table ───────────────────────────────────────────────────────

function TransactionsTable({ transactions }: { transactions: FinanceTransaction[] }) {
  return (
    <div style={panelStyle}>
      <h3 style={panelTitleStyle}>Transactions</h3>
      {transactions.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>No transactions yet</div>
      ) : (
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>Date</th>
              <th style={thStyle}>Flag</th>
              <th style={thStyle}>Payee</th>
              <th style={thStyle}>Narration</th>
              <th style={thStyle}>Tags</th>
              <th style={thStyle}>Status</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map((transaction) => (
              <tr key={transaction.directive_id}>
                <td style={{ ...tdStyle, ...monoStyle }}>{transaction.directive.date}</td>
                <td style={{ ...tdStyle, ...monoStyle }}>{transaction.flag}</td>
                <td style={tdStyle}>{transaction.payee ?? ''}</td>
                <td style={tdStyle}>{transaction.narration ?? ''}</td>
                <td style={tdStyle}>{transaction.tags.map((tag) => `#${tag}`).join(' ')}</td>
                <td style={tdStyle}><span style={statusBadge(transaction.directive.status)}>{transaction.directive.status}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

// ── Account ledger ───────────────────────────────────────────────────────────

function AccountLedger({
  account, postings, onClose, onToggleVisibility,
}: {
  account: FinanceAccount
  postings: FinancePosting[]
  onClose: () => void
  onToggleVisibility: (visibility: 'space' | 'private') => Promise<void>
}) {
  const [visibilityError, setVisibilityError] = useState<string | null>(null)
  return (
    <div style={panelStyle}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <h3 style={{ ...panelTitleStyle, flex: 1 }}>Ledger — {account.name}</h3>
        {account.owner_user_id && (
          <button
            style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }}
            onClick={() => {
              onToggleVisibility(account.visibility === 'private' ? 'space' : 'private')
                .then(() => setVisibilityError(null))
                .catch((err) => setVisibilityError(err instanceof Error ? err.message : 'Not allowed'))
            }}
          >
            {account.visibility === 'private' ? 'Share with space' : 'Make private'}
          </button>
        )}
        <button style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }} onClick={onClose}>Close view</button>
      </div>
      {visibilityError && <div style={{ ...errorTextStyle, marginBottom: 6 }}>{visibilityError}</div>}
      {postings.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>No posted entries</div>
      ) : (
        <table style={tableStyle}>
          <tbody>
            {postings.map((posting) => (
              <tr key={posting.id}>
                <td style={{ ...tdStyle, ...monoStyle, textAlign: 'right' }}>
                  {posting.amount_text ?? '—'} {posting.commodity_symbol ?? ''}
                </td>
                <td style={tdStyle}>{posting.account_name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

// ── Balances panel ───────────────────────────────────────────────────────────

const BALANCE_SCOPES: Array<{ id: FinanceBalanceScope; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'shared', label: 'Shared' },
  { id: 'personal', label: 'Mine' },
]

function BalancesPanel({
  balances, scope, onScopeChange,
}: {
  balances: FinanceBalancePosition[]
  scope: FinanceBalanceScope
  onScopeChange: (scope: FinanceBalanceScope) => void
}) {
  return (
    <div style={panelStyle}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <h3 style={{ ...panelTitleStyle, flex: 1 }}>Balances</h3>
        {BALANCE_SCOPES.map((candidate) => (
          <button
            key={candidate.id}
            aria-pressed={scope === candidate.id}
            onClick={() => onScopeChange(candidate.id)}
            style={{
              ...buttonStyle, padding: '2px 8px', fontSize: 12,
              background: scope === candidate.id ? 'var(--accent)' : 'var(--card)',
              color: scope === candidate.id ? 'var(--accent-foreground)' : 'var(--foreground)',
              borderColor: scope === candidate.id ? 'var(--primary)' : 'var(--border)',
            }}
          >
            {candidate.label}
          </button>
        ))}
      </div>
      {balances.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>No posted balances</div>
      ) : (
        <table style={tableStyle}>
          <tbody>
            {balances.map((balance) => (
              <tr key={balance.accountId}>
                <td style={tdStyle}>{balance.accountName}</td>
                <td style={{ ...tdStyle, ...monoStyle, textAlign: 'right' }}>
                  {balance.positions.join(', ')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

// ── Validation panel ─────────────────────────────────────────────────────────

function ValidationPanel({
  errors, checkedAt, onValidate,
}: {
  errors: FinanceValidationError[]
  checkedAt: string | null
  onValidate: () => void
}) {
  return (
    <div style={panelStyle}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <h3 style={{ ...panelTitleStyle, flex: 1 }}>Validation</h3>
        <button style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }} onClick={onValidate}>Run checks</button>
      </div>
      {checkedAt === null ? (
        <div style={{ fontSize: 13, color: 'var(--muted-foreground)' }}>Not checked yet</div>
      ) : errors.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--success)' }}>No validation errors</div>
      ) : (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {errors.map((error, index) => (
            <li key={index} style={{ ...errorTextStyle, marginBottom: 4 }}>
              <span style={{ ...monoStyle, fontSize: 11, background: 'color-mix(in srgb, var(--destructive) 12%, var(--card))', borderRadius: 4, padding: '1px 5px', marginRight: 6 }}>
                {error.code}
              </span>
              {error.directive_id ? `entry ${error.directive_id}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── Import / export ──────────────────────────────────────────────────────────

const IMPORT_STATUS_LABEL: Record<FinanceImportEntryStatus, string> = {
  imported: 'Imported as proposed',
  pending_mapping: 'Waiting for an account or commodity',
  needs_review: 'Matches an earlier import',
  duplicate: 'Already imported',
  error: 'Failed',
  excluded: 'Not imported',
}

const IMPORT_STATUS_ORDER: FinanceImportEntryStatus[] = [
  'pending_mapping', 'needs_review', 'error', 'excluded', 'duplicate', 'imported',
]

function importSummaryLine(result: FinanceImportResult): string {
  const parts = [`${result.created_directives} new`]
  for (const status of IMPORT_STATUS_ORDER) {
    const count = result.summary[status]
    if (count > 0) parts.push(`${count} ${IMPORT_STATUS_LABEL[status].toLowerCase()}`)
  }
  return `${result.batch_existed ? 'Retried an earlier upload of this file' : 'Imported'}: ${parts.join(', ')}. Imported entries wait for review before they post.`
}

function ImportEntryRow({
  entry, accounts, onMap, onReview,
}: {
  entry: FinanceImportEntry
  accounts: FinanceAccount[]
  onMap: (entryId: string, mapping: Record<string, string>) => Promise<void>
  onReview: (entryId: string, decision: 'import' | 'duplicate') => Promise<void>
}) {
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const openAccounts = accounts.filter((account) =>
    !entry.entry_date || (account.opened_at <= entry.entry_date && (!account.closed_at || account.closed_at >= entry.entry_date)))
  const mappingComplete = entry.missing_accounts.every((name) => mapping[name])

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <li style={{ padding: '8px 0', borderTop: '1px solid var(--border)', fontSize: 13 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--muted-foreground)', fontSize: 12 }}>line {entry.source_lineno}</span>
        <span style={{ fontWeight: 600 }}>{IMPORT_STATUS_LABEL[entry.status]}</span>
        <span style={{ color: 'var(--muted-foreground)' }}>{entry.entry_type}{entry.entry_date ? ` · ${entry.entry_date}` : ''}</span>
      </div>
      <pre style={{ ...monoStyle, fontSize: 12, whiteSpace: 'pre-wrap', background: 'var(--muted)', borderRadius: 'var(--radius-md)', padding: '6px 8px', margin: '6px 0' }}>
        {entry.raw_text}
      </pre>
      {entry.errors.length > 0 && (
        <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
          {entry.errors.map((entryError, index) => (
            <li key={index} style={entry.status === 'imported' || entry.status === 'excluded' ? { color: 'var(--warning)' } : errorTextStyle}>
              {entryError.code}: {entryError.message}
            </li>
          ))}
        </ul>
      )}
      {entry.status === 'pending_mapping' && entry.missing_commodities.length > 0 && (
        <div style={{ color: 'var(--warning)' }}>
          Add {entry.missing_commodities.join(', ')} in Commodities, then retry the import.
        </div>
      )}
      {entry.status === 'pending_mapping' && entry.missing_accounts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          {entry.missing_accounts.map((name) => (
            <label key={name} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <span style={{ ...monoStyle, fontSize: 12 }}>{name}</span>
              <span style={{ color: 'var(--muted-foreground)' }}>→</span>
              <select
                aria-label={`Account for ${name}`}
                value={mapping[name] ?? ''}
                onChange={(e) => setMapping({ ...mapping, [name]: e.target.value })}
                style={inputStyle}
              >
                <option value="">Open it in Accounts, or map to…</option>
                {openAccounts.map((account) => (
                  <option key={account.id} value={account.id}>{account.name}</option>
                ))}
              </select>
            </label>
          ))}
          <div>
            <button
              style={primaryButtonStyle}
              disabled={busy || !mappingComplete}
              onClick={() => void run(() => onMap(entry.id, mapping))}
            >
              Map and import
            </button>
          </div>
        </div>
      )}
      {entry.status === 'needs_review' && (
        <div style={{ display: 'flex', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
          <button style={buttonStyle} disabled={busy} onClick={() => void run(() => onReview(entry.id, 'duplicate'))}>
            Same record, skip
          </button>
          <button style={primaryButtonStyle} disabled={busy} onClick={() => void run(() => onReview(entry.id, 'import'))}>
            Import as a new record
          </button>
        </div>
      )}
      {error && <div style={{ ...errorTextStyle, marginTop: 4 }}>{error}</div>}
    </li>
  )
}

function ImportPanel({
  api, bookId, accounts, onChanged, onDone,
}: {
  api: FinanceApi
  bookId: string
  accounts: FinanceAccount[]
  onChanged: () => void
  onDone: () => void
}) {
  const [text, setText] = useState('')
  const [result, setResult] = useState<FinanceImportResult | null>(null)
  const [history, setHistory] = useState<{
    batches: FinanceImportBatch[]
    nextOffset?: number
    loading: boolean
    error: string | null
  }>({ batches: [], loading: true, error: null })
  const [offset, setOffset] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    setHistory((current) => ({ ...current, loading: true, error: null }))
    void (offset === 0 ? api.listImports(bookId) : api.listImports(bookId, offset)).then(
      (listed) => {
        if (!active) return
        setHistory((current) => {
          const prior = offset === 0 ? [] : current.batches
          const ids = new Set(prior.map((batch) => batch.id))
          return {
            batches: [...prior, ...listed.imports.filter((batch) => !ids.has(batch.id))],
            nextOffset: listed.next_offset,
            loading: false,
            error: null,
          }
        })
      },
      () => {
        if (active) setHistory((current) => ({ ...current, loading: false, error: 'Could not load import history' }))
      },
    )
    return () => { active = false }
  }, [api, bookId, offset, historyRevision])

  const apply = async (work: () => Promise<FinanceImportResult>, refreshHistory = true) => {
    setBusy(true)
    setError(null)
    try {
      const next = await work()
      setResult(next)
      if (refreshHistory) {
        setOffset(0)
        setHistoryRevision((current) => current + 1)
      }
      if (next.created_directives > 0) onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed')
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    if (!text.trim()) {
      setError('Paste Beancount text first')
      return
    }
    await apply(() => api.importBeancount(bookId, { text }))
  }

  const unfinished = history.batches.filter((batch) =>
    batch.summary.pending_mapping + batch.summary.needs_review + batch.summary.error > 0
    && batch.id !== result?.import_source.id)
  const needsReview = result?.entries.filter((entry) => entry.status === 'needs_review') ?? []
  const shownEntries = result?.entries.filter((entry) => entry.status !== 'imported') ?? []

  return (
    <div style={{ ...panelStyle, background: 'var(--card)', color: 'var(--card-foreground)', borderColor: 'var(--border)' }}>
      <h3 style={{ ...panelTitleStyle, color: 'var(--muted-foreground)' }}>Import Beancount</h3>
      <textarea
        aria-label="Beancount text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'2026-01-04 * "Tesco" "Groceries"\n  Assets:Bank:Checking  -12.50 USD\n  Expenses:Food\n…'}
        style={{ ...inputStyle, ...monoStyle, background: 'var(--input)', borderColor: 'var(--border)', width: '100%', minHeight: 140, whiteSpace: 'pre', resize: 'vertical' }}
      />
      <div style={{ fontSize: 12, color: 'var(--muted-foreground)', marginTop: 6 }}>
        Transactions and other dated entries are imported as proposed and post after review. Accounts, commodities
        and options are not created from a file: open them in Accounts and Commodities, then map or retry.
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
        <div style={{ flex: 1 }} />
        <button style={importButtonStyle} onClick={onDone}>Close</button>
        <button style={primaryButtonStyle} disabled={busy} onClick={() => void submit()}>Run import</button>
      </div>
      {error && <div style={{ ...errorTextStyle, marginTop: 8 }}>{error}</div>}
      {unfinished.length > 0 && (
        <div style={{ marginTop: 12, fontSize: 13 }}>
          <div style={{ color: 'var(--muted-foreground)', marginBottom: 4 }}>Earlier imports with unfinished entries</div>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {unfinished.map((batch) => (
              <li key={batch.id}>
                <button
                  style={{ ...importButtonStyle, padding: '2px 8px', fontSize: 12 }}
                  disabled={busy}
                  onClick={() => void apply(() => api.getImport(bookId, batch.id), false)}
                >
                  {batch.source_name ?? batch.id} · {batch.summary.pending_mapping} waiting, {batch.summary.needs_review} to review, {batch.summary.error} failed
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {history.error && (
        <div style={{ marginTop: 8 }}>
          <div style={{ ...errorTextStyle, color: 'var(--destructive)' }} role="alert">{history.error}</div>
          <button style={importButtonStyle} disabled={busy} onClick={() => setHistoryRevision((current) => current + 1)}>
            Retry import history
          </button>
        </div>
      )}
      {!history.error && history.nextOffset !== undefined && (
        <div style={{ marginTop: 8 }}>
          <button style={importButtonStyle} disabled={busy || history.loading} onClick={() => setOffset(history.nextOffset!)}>
            More imports
          </button>
        </div>
      )}
      {result && (
        <div style={{ marginTop: 12, fontSize: 13 }}>
          <div style={{ color: 'var(--success)' }}>{importSummaryLine(result)}</div>
          {result.errors.length > 0 && (
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {result.errors.map((entryError: FinanceLedgerError, index: number) => (
                <li key={index} style={errorTextStyle}>
                  {entryError.code}: {entryError.message}
                  {entryError.source ? ` (line ${entryError.source.lineno})` : ''}
                </li>
              ))}
            </ul>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            {(result.summary.pending_mapping > 0 || result.summary.error > 0) && (
              <button style={importButtonStyle} disabled={busy} onClick={() => void apply(() => api.retryImport(bookId, result.import_source.id))}>
                Retry unfinished entries
              </button>
            )}
            {needsReview.length > 1 && (
              <>
                <button style={importButtonStyle} disabled={busy} onClick={() => void apply(() => api.reviewImportEntries(bookId, result.import_source.id, 'duplicate'))}>
                  Skip all {needsReview.length} matches as the same records
                </button>
                <button style={buttonStyle} disabled={busy} onClick={() => void apply(() => api.reviewImportEntries(bookId, result.import_source.id, 'import'))}>
                  Import all {needsReview.length} matches as new records
                </button>
              </>
            )}
          </div>
          {shownEntries.length > 0 && (
            <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
              {shownEntries.map((entry) => (
                <ImportEntryRow
                  key={entry.id}
                  entry={entry}
                  accounts={accounts}
                  onMap={(entryId, mapping) => apply(() => api.mapImportEntry(bookId, result.import_source.id, entryId, mapping))}
                  onReview={(entryId, decision) => apply(() => api.reviewImportEntries(bookId, result.import_source.id, decision, [entryId]))}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function ExportPanel({ content, onDone }: { content: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <div style={{ ...panelStyle, background: 'var(--muted)', borderColor: 'var(--primary)' }}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <h3 style={{ ...panelTitleStyle, flex: 1 }}>Beancount export</h3>
        <button
          style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12, marginRight: 6 }}
          onClick={() => {
            void navigator.clipboard?.writeText(content)
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button style={{ ...buttonStyle, padding: '2px 8px', fontSize: 12 }} onClick={onDone}>Close</button>
      </div>
      <pre style={{ ...monoStyle, fontSize: 12, whiteSpace: 'pre-wrap', background: 'var(--muted)', borderRadius: 'var(--radius-md)', padding: 12, maxHeight: 320, overflow: 'auto', margin: 0 }}>
        {content}
      </pre>
    </div>
  )
}

// ── Main page ────────────────────────────────────────────────────────────────

type ActionPanel = 'none' | 'transaction' | 'import' | 'export'

function FinanceLedgerView({ api, book, books, onSelectBook, onCreateBook }: {
  api: FinanceApi
  book: FinanceBook
  books: FinanceBook[]
  onSelectBook: (bookId: string) => void
  onCreateBook: (name: string, currency: string) => Promise<void>
}) {
  const [accounts, setAccounts] = useState<FinanceAccount[]>([])
  const [commodities, setCommodities] = useState<FinanceCommodity[]>([])
  const [transactions, setTransactions] = useState<FinanceTransaction[]>([])
  const [balances, setBalances] = useState<FinanceBalancePosition[]>([])
  const [validationErrors, setValidationErrors] = useState<FinanceValidationError[]>([])
  const [validatedAt, setValidatedAt] = useState<string | null>(null)
  const [balanceScope, setBalanceScope] = useState<FinanceBalanceScope>('all')
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null)
  const [ledgerPostings, setLedgerPostings] = useState<FinancePosting[]>([])
  const [panel, setPanel] = useState<ActionPanel>('none')
  const [exportContent, setExportContent] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)

  // Bumped by every reload so the open account ledger below is re-read with
  // the rest of the book: a posting just made shows up in it.
  const [ledgerVersion, setLedgerVersion] = useState(0)
  const reload = useCallback(() => {
    setLedgerVersion((current) => current + 1)
    Promise.all([
      api.listAccounts(book.id),
      api.listCommodities(book.id),
      api.listTransactions(book.id),
      api.getBalances(book.id, balanceScope),
    ])
      .then(([accountsResult, commoditiesResult, transactionsResult, balancesResult]) => {
        setAccounts(accountsResult.accounts)
        setCommodities(commoditiesResult.commodities)
        setTransactions(transactionsResult.transactions)
        setBalances(balancesResult.balances)
        setLoadError(null)
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'Failed to load ledger'))
  }, [api, book.id, balanceScope])

  useEffect(() => {
    setValidatedAt(null)
    reload()
  }, [reload])

  useEffect(() => {
    if (!selectedAccountId) {
      setLedgerPostings([])
      return
    }
    // A slower answer for an account selected earlier must not replace the
    // rows of the one selected now.
    let stale = false
    api.getAccountLedger(book.id, selectedAccountId)
      .then((result) => { if (!stale) setLedgerPostings(result.postings) })
      .catch(() => { if (!stale) setLedgerPostings([]) })
    return () => { stale = true }
  }, [api, book.id, selectedAccountId, ledgerVersion])

  const selectedAccount = accounts.find((account) => account.id === selectedAccountId) ?? null

  return (
    <div className={buttonStates} style={{ maxWidth: 1080, margin: '0 auto', padding: '28px 24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
        <BookToolbar books={books} activeBookId={book.id} onSelect={onSelectBook} onCreate={onCreateBook} />
        <div style={{ flex: 1 }} />
        <button style={primaryButtonStyle} onClick={() => setPanel(panel === 'transaction' ? 'none' : 'transaction')}>
          + Transaction
        </button>
        <button style={importButtonStyle} onClick={() => setPanel(panel === 'import' ? 'none' : 'import')}>Import</button>
        <button
          style={buttonStyle}
          onClick={() => {
            api.exportBeancount(book.id)
              .then((result) => { setExportContent(result.content); setPanel('export') })
              .catch((err) => setLoadError(err instanceof Error ? err.message : 'Export failed'))
          }}
        >
          Export
        </button>
      </div>

      {loadError && <div style={{ ...errorTextStyle, marginBottom: 12 }}>{loadError}</div>}

      {panel === 'transaction' && (
        <div style={{ marginBottom: 16 }}>
          <TransactionEditor
            accounts={accounts}
            commodities={commodities}
            defaultCurrency={book.operating_currency}
            onCancel={() => setPanel('none')}
            onSubmit={async (input) => {
              await api.createTransaction(book.id, { ...input, post: true })
              setPanel('none')
              reload()
            }}
          />
        </div>
      )}
      {panel === 'import' && (
        <div style={{ marginBottom: 16 }}>
          <ImportPanel
            key={book.id}
            api={api}
            bookId={book.id}
            accounts={accounts}
            onChanged={reload}
            onDone={() => setPanel('none')}
          />
        </div>
      )}
      {panel === 'export' && (
        <div style={{ marginBottom: 16 }}>
          <ExportPanel content={exportContent} onDone={() => setPanel('none')} />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <AccountsPanel
            accounts={accounts}
            commodities={commodities}
            bookCurrency={book.operating_currency}
            selectedAccountId={selectedAccountId}
            onSelect={setSelectedAccountId}
            onCreate={async (input) => {
              await api.createAccount(book.id, input)
              reload()
            }}
          />
          <CommoditiesPanel
            commodities={commodities}
            onCreate={async (symbol, commodityType) => {
              await api.createCommodity(book.id, { symbol, commodity_type: commodityType })
              reload()
            }}
          />
        </div>

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {selectedAccount && (
            <AccountLedger
              account={selectedAccount}
              postings={ledgerPostings}
              onClose={() => setSelectedAccountId(null)}
              onToggleVisibility={async (visibility) => {
                await api.setAccountVisibility(book.id, selectedAccount.id, visibility)
                reload()
              }}
            />
          )}
          <TransactionsTable transactions={transactions} />
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 260 }}>
              <BalancesPanel balances={balances} scope={balanceScope} onScopeChange={setBalanceScope} />
            </div>
            <div style={{ flex: 1, minWidth: 260 }}>
              <ValidationPanel
                errors={validationErrors}
                checkedAt={validatedAt}
                onValidate={() => {
                  api.validateBook(book.id)
                    .then((result) => { setValidationErrors(result.errors); setValidatedAt(new Date().toISOString()) })
                    .catch((err) => setLoadError(err instanceof Error ? err.message : 'Validation failed'))
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function FinancePage({ host }: { host: FinanceWebHost }) {
  const { api } = host
  const [books, setBooks] = useState<FinanceBook[]>([])
  const [booksLoaded, setBooksLoaded] = useState(false)
  const [booksError, setBooksError] = useState<string | null>(null)
  const [activeBookId, setActiveBookId] = useState<string | null>(null)

  const loadBooks = useCallback(() => {
    api.listBooks()
      .then((result) => {
        setBooks(result.books)
        setBooksError(null)
        setActiveBookId((current) =>
          current && result.books.some((book) => book.id === current)
            ? current
            : result.books[0]?.id ?? null,
        )
        setBooksLoaded(true)
      })
      .catch((err) => {
        // Not "no books": a list that could not be read must not invite a
        // second copy of a book that is there.
        setBooksError(err instanceof Error ? err.message : 'Failed to load books')
        setBooksLoaded(true)
      })
  }, [api])

  useEffect(() => {
    loadBooks()
  }, [loadBooks])

  const createBook = async (name: string, currency: string) => {
    const result = await api.createBook({ name, base_currency: currency })
    try {
      // Register the default currency so postings in it work out of the box.
      await api.createCommodity(result.book.id, { symbol: currency, commodity_type: 'currency' })
    } catch {
      // Commodity can still be added manually from the commodities panel.
    }
    setBooks((current) => [result.book, ...current])
    setActiveBookId(result.book.id)
  }

  const activeBook = books.find((book) => book.id === activeBookId) ?? null

  if (!booksLoaded) {
    return <div style={{ padding: 40, color: 'var(--muted-foreground)', fontSize: 14 }}>Loading…</div>
  }

  if (!activeBook) {
    return (
      <div className={buttonStates} style={{ maxWidth: 560, margin: '60px auto', padding: '0 24px' }}>
        <BookToolbar books={books} activeBookId={null} onSelect={setActiveBookId} onCreate={createBook} />
        {booksError ? (
          <div style={{ ...errorTextStyle, marginTop: 16 }}>{booksError}</div>
        ) : (
          <p style={{ color: 'var(--muted-foreground)', fontSize: 14, marginTop: 16 }}>
            Create your first book to start recording accounts and transactions.
          </p>
        )}
      </div>
    )
  }

  return (
    // Keyed by the book so switching books gives this view fresh state. Do not
    // reset that state from an effect on `book.id`: the effect also runs on
    // mount and undoes a click that landed first.
    <FinanceLedgerView
      key={activeBook.id}
      api={api}
      book={activeBook}
      books={books}
      onSelectBook={setActiveBookId}
      onCreateBook={createBook}
    />
  )
}

export function createFinancePage(host: FinanceWebHost): ComponentType {
  return function FinancePageWithHost() {
    return <FinancePage host={host} />
  }
}
