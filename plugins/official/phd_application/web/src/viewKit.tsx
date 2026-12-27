import { useCallback, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ComponentType, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import type { UpcomingDeadline } from './records';
import type { PluginOperationId, PluginViewContext, OperationOutcome, ScheduleSpec } from '@rainver/protocol';

/** The host's shared controls and helpers as the bundled views see them (structural types), and the views' common helpers. */
export type El<P> = ComponentType<P>;
export interface NextTask { id: string; title: string; due_at: string | null; due_date_only?: boolean; start_after?: string | null; priority?: string; updated_at?: string; status: string }
export type WorkTone = 'urgent' | 'decision' | 'schedule' | 'done' | 'neutral';
export interface UI {
  overviewDraft?: {current:unknown};
  loadReminders?: () => Promise<{id:string; title:string; at:string; search?:string; task:string|null; application:string|null; markRead:()=>Promise<void>}[]>;
  completeProjectTask?: (id:string) => Promise<void>;
  loadProjectTasks: () => Promise<NextTask[]>;
  TaskLink: El<{ id: string; className?: string; children: ReactNode }>;
  CalendarDayLink?: El<{ day: string; children: ReactNode }>;
  ProjectUpdatesLink?: El<Record<string, never>>;
  renderOverviewGmailNotice?: () => ReactNode;
  hasProjectOverview: boolean;
  renderAgentSetup: (shortcut?: { setupEntry: string; label: string; setupLabel?: string; hideWhenUnconfigured?: boolean }, options?: { compact?: boolean }) => ReactNode;
  formatInstant: (instant: string, options?: {timeZone?: string}) => string;
  /** Any stored time rule in the person's language (the host's shared rule formatter). */
  formatSchedule: (spec: ScheduleSpec) => string;
  Button: El<ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean; variant?: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'success'; size?: 'default' | 'sm' | 'lg' | 'icon' }>;
  Input: El<InputHTMLAttributes<HTMLInputElement>>;
  Textarea: El<TextareaHTMLAttributes<HTMLTextAreaElement>>;
  DatePicker: El<{ value: string; onChange: (value: string) => void; ariaLabel: string; disabled?: boolean; triggerClassName?: string }>;
  Select: El<{ options: { value: string; label: string; disabled?: boolean }[]; value: string; onChange: (value: string) => void; ariaLabel?: string; size?: 'sm' | 'md'; disabled?: boolean; className?: string }>;
  /** The host's shared dialog (Radix): focus stays inside, Escape asks to close, the page behind does not scroll. */
  Dialog: El<{ open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }>;
  DialogContent: El<HTMLAttributes<HTMLDivElement> & { showClose?: boolean; onCloseAutoFocus?: (event: Event) => void }>;
  DialogTitle: El<HTMLAttributes<HTMLHeadingElement>>;
  DialogDescription: El<HTMLAttributes<HTMLParagraphElement>>;
  Badge: El<HTMLAttributes<HTMLSpanElement> & { variant?: 'default' | 'secondary' | 'success' | 'warning' | 'destructive' | 'muted' | 'outline' }>;
  Card: El<HTMLAttributes<HTMLDivElement>>;
  CardHeader: El<HTMLAttributes<HTMLDivElement>>;
  CardTitle: El<HTMLAttributes<HTMLHeadingElement>>;
  CardContent: El<HTMLAttributes<HTMLDivElement>>;
  /** The host's shared tabs (Radix): keyboard, focus and selection conventions come with them. */
  Tabs: El<{ value: string; onValueChange: (value: string) => void; className?: string; children: ReactNode }>;
  TabsList: El<HTMLAttributes<HTMLDivElement>>;
  TabsTrigger: El<ButtonHTMLAttributes<HTMLButtonElement> & { value: string }>;
  TabsContent: El<HTMLAttributes<HTMLDivElement> & { value: string }>;
  /** The host's Project overview lists: the colour bar, the state in words, title, basis, actions on the right. */
  WorkSection: El<{ title: ReactNode; headingId: string; count?: number; action?: ReactNode; children: ReactNode }>;
  WorkList: El<{ limit?: number; children: ReactNode }>;
  WorkRow: El<{ tone?: WorkTone; status?: ReactNode; title: ReactNode; basis?: ReactNode; hint?: ReactNode; actions?: ReactNode; quiet?: boolean; stack?: boolean }>;
  ScheduleRow: El<{ day: string; time?: string | null; title: string; detail?: ReactNode; link: (props: { className: string; children: ReactNode }) => ReactNode }>;
  WorkDisclosure: El<{ title: ReactNode; count?: number; defaultOpen?: boolean; children: ReactNode }>;
  locale?: string;
  t: (key: string, options?: Record<string, unknown>) => string;
  formatDay: (day: string) => string;
  ProposalLink: El<{ id: string }>;
  projectDocuments?: {
    listNotes: (offset: number) => Promise<{ items: { id: string; title: string; version: number }[]; more: boolean }>;
    createNote: (title: string) => Promise<{ id: string; title: string; version: number }>;
  };
  /** The first page of a PDF beside its title, or an icon. */
  FileCover: El<{ address: string | null }>;
  projectMaterialFiles?: {
    listOriginals: (offset: number) => Promise<{ items: { id: string; title: string; canOpen: boolean; canRead: boolean; cover: string | null }[]; more: boolean }>;
    uploadOriginal: (file: File, key: string) => Promise<{ artifact_id: string }>;
    /** What this tab is still sending, at once and on every change. */
    watchUploads: (listener: (uploads: { key: string; id: string | null; name: string; received: number; total: number }[]) => void) => () => void;
    /** Opens a document, or one that is still on its way, in the host's viewer. */
    readOriginal: (artifactId: string) => void;
    readUpload: (uploadId: string) => void;
    downloadOriginal: (artifactId: string) => Promise<void>;
    listFolders: (offset: number) => Promise<{ items: { id: string; name: string }[]; more: boolean }>;
    listFiles: (folderId: string, path: string, offset: number) => Promise<{ items: { name: string; path: string; type: 'file' | 'dir' }[]; next?: number }>;
    uploadText: (folderId: string, directory: string, file: File) => Promise<string>;
  };
  ProjectFilesLink: El<{ folderId?: string; path?: string; children: ReactNode }>;
  /** The host's Project material list (core Project Reading), on the Materials entry only. */
  ProjectReading?: El<{ spaceId: string; projectId: string }>;
  NoteLink: El<{ noteId: string; children: ReactNode }>;
  entrySearch: string;
  captureViewAlerts?: (signal: AbortSignal) => Promise<(
    isViewing: (search: string, titles: readonly string[]) => boolean,
  ) => Promise<boolean>>;
  navigateEntry: (entry: string, search: string) => void;
  setEntrySearch: (search: string) => void;
  EntryLink: El<{ entry: string; search?: string; action?: boolean | 'back'; className?: string; children: ReactNode }>;
}
export type Ctx = PluginViewContext<UI>;

export const op = (name: string) => `plugin.phd_application.${name}` as PluginOperationId;
export const k = (key: string) => `plugin_phd_application.${key}`;
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const blank = (value: string) => value.trim() === '' ? null : value.trim();
export const field = 'block space-y-1.5 text-sm';
export const queryFailureReason = (error: unknown) =>
  (error as { payload?: { error?: { metadata?: { reason?: unknown } } } })?.payload?.error?.metadata?.reason;
export const touch = 'max-md:min-h-[44px]';

/** Reads and writes through the scoped port; a refusal reason becomes translated copy, never raw server text. */
export function useOperations(ctx: Ctx) {
  const { ops, ui, projectId } = ctx;
  const port = useRef(ops);
  useLayoutEffect(() => { port.current = ops; }, [ops]);
  const query = useCallback(async <T,>(name: string, input: Record<string, unknown>): Promise<T> => {
    const result = await port.current.query<T>(op(name), { project_id: projectId, ...input });
    if ('status' in result && result.status === 'succeeded') return result.data;
    throw new Error('query_failed');
  }, [projectId]);
  const command = useCallback(async <T,>(name: string, input: Record<string, unknown>): Promise<OperationOutcome<T>> =>
    {
      const outcome = await port.current.command<T>(op(name), { project_id: projectId, ...input }, crypto.randomUUID());
      if ('error' in outcome) throw Object.assign(new Error('command_failed'), {payload: outcome});
      return outcome;
    }, [projectId]);
  const reason = useCallback((error: unknown) => {
    const code = queryFailureReason(error);
    return typeof code === 'string' ? ui.t(k(`errors.${code}`), { defaultValue: ui.t(k('errors.generic')) }) : ui.t(k('errors.generic'));
  }, [ui]);
  return { query, command, reason };
}

export function deadlineDisplay(ui: UI, deadline: Omit<UpcomingDeadline, 'due_on'> & {due_on: string | null}) {
  return {
    date: deadline.official_at ? ui.formatInstant(deadline.official_at) : deadline.due_on ? ui.formatDay(deadline.due_on) : '',
    label: deadline.source_kind === 'official' ? ui.t(k('official_application_deadline')) : deadline.label || ui.t(k('deadline_kind.' + deadline.kind)),
  };
}

export function deadlineLabel(ui: UI, deadline: UpcomingDeadline) {
  const {date, label} = deadlineDisplay(ui, deadline);
  return date + ' · ' + label;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className={field}><span className="font-medium">{label}</span>{children}{hint && <span className="block text-xs text-muted-foreground">{hint}</span>}</label>;
}

export function DateField({ ctx, label, value, onChange, disabled }: {
  ctx: Ctx; label: string; value: string; onChange: (value: string) => void; disabled?: boolean;
}) {
  const { DatePicker } = ctx.ui;
  return <div className={field}><span className="font-medium">{label}</span>
    <DatePicker ariaLabel={label} value={value} onChange={onChange} disabled={disabled} triggerClassName={touch} />
  </div>;
}

export function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return <details className="rounded-lg border border-border px-3">
    <summary className="cursor-pointer rounded-sm py-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring">
      {title}
    </summary>
    <div className="space-y-3 pb-3">{children}</div>
  </details>;
}

export function Notice({ text, tone = 'status' }: { text: string; tone?: 'status' | 'alert' }) {
  return text ? <p role={tone} className={tone === 'alert' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>{text}</p> : null;
}

export function TaskStatusBadge({ ctx, status }: { ctx: Ctx; status: string }) {
  const { Badge, t } = ctx.ui;
  return <Badge variant="outline">{t(`board_ui.${status}`, {defaultValue: status})}</Badge>;
}
