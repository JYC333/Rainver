import { useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileCode, FileText, Folder, Loader } from 'lucide-react'
import type { FileNode, GitChangedFile } from '../../types/api'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { useAppTranslation } from '../../i18n'
import { formatBytes } from '../../i18n/format'

export const STATUS_VARIANT: Record<string, string> = {
  modified:  'bg-warning/5 text-warning',
  added:     'bg-success/5 text-success',
  deleted:   'bg-destructive/5 text-destructive',
  untracked: 'bg-success/5 text-success',
  renamed:   'bg-accent text-accent-foreground',
}

/** Text colour and one-letter marker per Git status, the way an editor's explorer tints changed files. */
const STATUS_TEXT: Record<string, { className: string; letter: string }> = {
  modified:  { className: 'text-warning', letter: 'M' },
  added:     { className: 'text-success', letter: 'A' },
  untracked: { className: 'text-success', letter: 'U' },
  deleted:   { className: 'text-destructive', letter: 'D' },
  renamed:   { className: 'text-accent-foreground', letter: 'R' },
}

/** `git status` paths keyed for tree lookup; an untracked directory (`dir/`) covers everything beneath it. */
export function changeIndex(files: readonly GitChangedFile[]): Map<string, GitChangedFile['status']> {
  return new Map(files.map(file => [file.path.replace(/\/$/, ''), file.status]))
}

function changeStatusFor(path: string, changes: Map<string, GitChangedFile['status']> | undefined): GitChangedFile['status'] | null {
  if (!changes || changes.size === 0) return null
  const direct = changes.get(path)
  if (direct) return direct
  for (const [changed, status] of changes) {
    if (path.startsWith(`${changed}/`)) return status
  }
  return null
}

/** A folder takes the colour of what it contains: green when everything under it is new, amber otherwise. */
function folderTint(path: string, changes: Map<string, GitChangedFile['status']> | undefined): string | null {
  if (!changes || changes.size === 0 || path === '.') return null
  let allNew = true
  let any = false
  for (const [changed, status] of changes) {
    if (changed !== path && !changed.startsWith(`${path}/`) && !path.startsWith(`${changed}/`)) continue
    any = true
    if (status !== 'untracked' && status !== 'added') allNew = false
  }
  if (!any) return null
  return allNew ? STATUS_TEXT.untracked!.className : STATUS_TEXT.modified!.className
}

export function FileTreeNode({
  node, depth, selectedPath, onFileSelect, changes, loadDirectory,
}: {
  node: FileNode
  depth: number
  selectedPath: string | null
  onFileSelect: (path: string, mode?: 'preview' | 'pinned') => void
  /** From `changeIndex`; when given, changed files and their folders are tinted by status. */
  changes?: Map<string, GitChangedFile['status']>
  loadDirectory?: (path: string, offset?: number) => Promise<FileNode>
}) {
  const { t } = useAppTranslation()
  const fileButton = useRef<HTMLButtonElement>(null)
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [open, setOpen] = useState(depth === 0)
  const [listing, setListing] = useState(node)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = async (offset = 0) => {
    if (!loadDirectory || loading) return
    setLoading(true)
    setError(null)
    try {
      const result = await loadDirectory(node.path, offset)
      setListing(previous => {
        if (!offset) return result
        const children: FileNode[] = []
        const seen = new Set<string>()
        for (const page of [previous.children, result.children]) {
          for (const child of page ?? []) {
            if (seen.has(child.path)) continue
            seen.add(child.path)
            children.push(child)
          }
        }
        return { ...result, children }
      })
    } catch {
      setError(t('project_files.directory_failed'))
    } finally {
      setLoading(false)
    }
  }
  const pl = depth * 12 + 8

  if (node.type === 'file') {
    const active = selectedPath === node.path
    const status = changeStatusFor(node.path, changes)
    const tint = status ? STATUS_TEXT[status] : undefined
    return (
      <>
      <button
        ref={fileButton}
        onClick={() => onFileSelect(node.path)}
        onDoubleClick={() => onFileSelect(node.path, 'pinned')}
        onMouseDown={event => { if (event.button === 1) event.preventDefault() }}
        onAuxClick={event => {
          if (event.button !== 1) return
          event.preventDefault()
          onFileSelect(node.path, 'pinned')
        }}
        onContextMenu={event => {
          event.preventDefault()
          const bounds = event.currentTarget.getBoundingClientRect()
          setMenuPosition({ x: event.clientX || bounds.left, y: event.clientY || bounds.bottom })
        }}
        title={status ? `${node.name} · ${t(`project_files.status.${status}`)}` : undefined}
        className={[
          'w-full flex items-center gap-1.5 py-[3px] text-xs text-left transition-colors rounded-sm max-md:min-h-[44px] max-md:gap-2.5 max-md:text-sm',
          active
            ? 'bg-primary/10 font-medium'
            : 'hover:bg-accent/50',
          tint ? tint.className : active ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
        ].join(' ')}
        style={{ paddingLeft: pl }}
      >
        <FileCode className="size-3 shrink-0 opacity-60" />
        <span className="truncate">{node.name}</span>
        <span className="ml-auto pr-2 flex items-center gap-1.5 text-xs">
          {node.size !== undefined && (
            <span className="text-muted-foreground">
              {formatBytes(node.size)}
            </span>
          )}
          {tint && <span className="font-semibold" aria-label={status ? t(`project_files.status.${status}`) : undefined}>{tint.letter}</span>}
        </span>
      </button>
      <DropdownMenu open={menuPosition !== null} onOpenChange={next => { if (!next) setMenuPosition(null) }}>
        <DropdownMenuTrigger asChild>
          <span aria-hidden="true" style={{ position: 'fixed', left: menuPosition?.x ?? 0, top: menuPosition?.y ?? 0, width: 0, height: 0 }} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={0} onCloseAutoFocus={event => { event.preventDefault(); fileButton.current?.focus() }}>
          <DropdownMenuItem onSelect={() => onFileSelect(node.path, 'pinned')}>{t('fileTree.openInNewTab')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      </>
    )
  }

  const dirty = folderTint(node.path, changes)
  return (
    <div>
      <button
        aria-expanded={open}
        onClick={() => {
          setOpen(v => !v)
          if (!open && listing.children === undefined) void load()
        }}
        className={[
          'w-full flex items-center gap-1 py-[3px] text-xs text-left hover:bg-accent/50 transition-colors rounded-sm max-md:min-h-[44px] max-md:gap-2 max-md:text-sm',
          dirty ?? 'text-foreground/80 hover:text-foreground',
        ].join(' ')}
        style={{ paddingLeft: pl }}
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <Folder className={`size-3 shrink-0 ${dirty ? 'opacity-80' : 'text-primary/60'}`} />
        <span className="font-medium">{node.name}</span>
      </button>
      {open && (
        <div>
          {listing.children?.map(child => (
            <FileTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              onFileSelect={onFileSelect}
              changes={changes}
              loadDirectory={loadDirectory}
            />
          ))}
          {loading && <p role="status" className="text-xs text-muted-foreground p-2 flex items-center gap-1"><Loader className="size-3 animate-spin" />{t('fileTree.loading')}</p>}
          {error && <button className="text-xs text-destructive p-2" onClick={() => void load(listing.next_offset ?? 0)}>{t('fileTree.retry')}</button>}
          {!loading && !error && listing.children?.length === 0 && <p className="text-xs text-muted-foreground p-2">{t('fileTree.empty')}</p>}
          {!loading && !error && listing.next_offset !== undefined && <button className="text-xs text-primary p-2" onClick={() => void load(listing.next_offset)}>{t('fileTree.more')}</button>}
        </div>
      )}
    </div>
  )
}

export function DiffViewer({ diff }: { diff: string }) {
  const { t } = useAppTranslation()
  const lines = diff.split('\n')
  if (!diff.trim()) {
    return (
      <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
        {t('project_files.no_diff')}
      </div>
    )
  }
  let inHunk = false
  function lineStyle(line: string): string {
    if (line.startsWith('diff ')) inHunk = false
    if (line.startsWith('@@')) {
      inHunk = true
      return 'bg-primary/5 text-accent-foreground'
    }
    if (inHunk && line.startsWith('+')) return 'bg-success/10 text-success'
    if (inHunk && line.startsWith('-')) return 'bg-destructive/10 text-destructive'
    if (!inHunk && /^(diff |index |--- |\+\+\+ )/.test(line)) return 'text-muted-foreground font-bold'
    return 'text-muted-foreground'
  }
  return (
    <pre className="text-xs font-mono leading-5 overflow-auto h-full p-4">
      {lines.map((line, i) => (
        <div
          key={i}
          className={lineStyle(line)}
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  )
}

export function CenterEmpty({ message, action }: { message?: string; action?: React.ReactNode }) {
  const { t } = useAppTranslation()
  return (
    <div className="flex flex-col items-center justify-center h-full gap-2 text-muted-foreground">
      <FileText className="size-8 opacity-30" />
      <p className="text-sm text-center px-4">{message ?? t('project_files.select')}</p>
      {action}
    </div>
  )
}
