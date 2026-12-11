import type { ComponentType, ReactNode } from 'react';
import type { PluginViewOps, PluginViewContext } from '@rainver/protocol';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { DatePicker } from '../../components/ui/date-picker';
import { Select } from '../../components/ui/select';
import { Badge } from '../../components/ui/badge';
import { Card, CardHeader, CardTitle, CardContent } from '../../components/ui/card';
import type { projectDocuments } from './projectDocuments';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs';
export type PluginOps = PluginViewOps;
/** Shared controls and translated helpers the host supplies to bundled plugin views; plugins never import app code. */
export interface PluginUi {
  Button: typeof Button;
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
  t: (key: string, options?: Record<string, unknown>) => string;
  /** A calendar day (`YYYY-MM-DD`) in the person's locale, via the shared formatter. */
  formatDay: (day: string) => string;
  formatInstant: (instant: string, options?: {timeZone?: string}) => string;
  locale?: string;
  loadProjectTasks: () => Promise<{ id: string; title: string; due_at: string | null; due_date_only?: boolean; start_after?: string | null; priority: string; updated_at: string; status: string }[]>;
  /** On the Project overview card in a Space with Calendar: opens the Calendar at that `YYYY-MM-DD` day. Read-only navigation. */
  CalendarDayLink?: ComponentType<{ day: string; children: ReactNode }>;
  TaskLink: ComponentType<{ id: string; children: ReactNode }>;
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
    children: ReactNode;
  }>;
}
export type PluginSlotContext = PluginViewContext<PluginUi>;
export type PluginSlotComponent = ComponentType<{
  ctx: PluginSlotContext;
}>;
