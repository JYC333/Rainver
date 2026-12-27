import type { ComponentType, ReactNode } from 'react';
import type { PluginViewOps, PluginViewContext, ScheduleSpec } from '@rainver/protocol';
import { Button } from '../../components/ui/button';
import { FileCover } from '../../components/file/FileCover';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { DatePicker } from '../../components/ui/date-picker';
import { Select } from '../../components/ui/select';
import { Badge } from '../../components/ui/badge';
import { Card, CardHeader, CardTitle, CardContent } from '../../components/ui/card';
import type { projectDocuments } from './projectDocuments';
import type { ScheduleRow, WorkDisclosure, WorkList, WorkRow, WorkSection } from '../projects/overview/WorkList';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs';
export type PluginOps = PluginViewOps;
/** Shared controls and translated helpers the host supplies to bundled plugin views; plugins never import app code. */
export interface PluginUi {
  Button: typeof Button;
  /** The first page of a PDF beside its title in a list, or an icon without one. */
  FileCover: typeof FileCover;
  Input: typeof Input;
  Textarea: typeof Textarea;
  Select: typeof Select;
  DatePicker: typeof DatePicker;
  Badge: typeof Badge;
  Card: typeof Card;
  CardHeader: typeof CardHeader;
  CardTitle: typeof CardTitle;
  CardContent: typeof CardContent;
  /** The shared tabs, for a view with sections of equal rank (keyboard and focus conventions included). */
  Tabs: typeof Tabs;
  TabsList: typeof TabsList;
  TabsTrigger: typeof TabsTrigger;
  TabsContent: typeof TabsContent;
  /** The Project overview's own lists, so a package's work reads as the same page as the rest of the Project. */
  WorkSection: typeof WorkSection;
  WorkList: typeof WorkList;
  WorkRow: typeof WorkRow;
  ScheduleRow: typeof ScheduleRow;
  WorkDisclosure: typeof WorkDisclosure;
  t: (key: string, options?: Record<string, unknown>) => string;
  /** A calendar day (`YYYY-MM-DD`) in the person's locale, via the shared formatter. */
  formatDay: (day: string) => string;
  formatInstant: (instant: string, options?: {timeZone?: string}) => string;
  /** Any stored time rule (`ScheduleSpec`) in the person's language, via the shared rule formatter. */
  formatSchedule: (spec: ScheduleSpec) => string;
  locale?: string;
  overviewDraft?: {current:unknown};
  loadReminders?: () => Promise<{id:string; title:string; at:string; search?:string; task:string|null; application:string|null; markRead:()=>Promise<void>}[]>;
  completeProjectTask?: (id:string) => Promise<void>;
  loadProjectTasks: () => Promise<{ id: string; title: string; due_at: string | null; due_date_only?: boolean; start_after?: string | null; priority: string; updated_at: string; status: string }[]>;
  /** On the Project overview card in a Space with Calendar: opens the Calendar at that `YYYY-MM-DD` day. Read-only navigation. */
  CalendarDayLink?: ComponentType<{ day: string; children: ReactNode }>;
  /** `className` replaces the inline link look, for a link that is a whole row. */
  TaskLink: ComponentType<{ id: string; className?: string; children: ReactNode }>;
  ProjectUpdatesLink?: ComponentType;
  renderOverviewGmailNotice?: () => ReactNode;
  hasProjectOverview: boolean;
  renderAgentSetup: (shortcut?: { setupEntry: string; label: string; setupLabel?: string; hideWhenUnconfigured?: boolean }, options?: { compact?: boolean }) => ReactNode;
  navigateEntry: (entry: string, search: string) => void;
  ProposalLink: ComponentType<{
    id: string;
  }>;
  projectDocuments?: ReturnType<typeof projectDocuments>['notes'];
  projectMaterialFiles?: ReturnType<typeof projectDocuments>['files'];
  /**
   * On a `project_documents: 'materials'` entry: the Project's one material list (core Project Reading → Materials),
   * read as the person through the core Reading API and gates. Pass the context's `spaceId` and `projectId`.
   */
  ProjectReading?: ComponentType<{ spaceId: string; projectId: string }>;
  ProjectFilesLink: ComponentType<{ folderId?: string; path?: string; children: ReactNode }>;
  /** Opens a Note in the shared Notes editor (its global route, which applies the Note's own access rules). */
  NoteLink: ComponentType<{
    noteId: string;
    children: ReactNode;
  }>;
  /** A link to one of this package's own `project.area` entries in the current Project; renders nothing elsewhere. */
  entrySearch: string;
  /** Acknowledge alerts targeting successfully loaded results in this entry. */
  captureViewAlerts?: (signal: AbortSignal) => Promise<(
    isViewing: (search: string, titles: readonly string[]) => boolean,
  ) => Promise<boolean>>;
  setEntrySearch: (search: string) => void;
  EntryLink: ComponentType<{
    entry: string;
    search?: string;
    action?: boolean | 'back';
    className?: string;
    children: ReactNode;
  }>;
}
export type PluginSlotContext = PluginViewContext<PluginUi>;
export type PluginSlotComponent = ComponentType<{
  ctx: PluginSlotContext;
}>;
