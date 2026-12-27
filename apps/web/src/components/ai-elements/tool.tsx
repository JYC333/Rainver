"use client";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import {
  ArrowRightLeftIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  FilePenIcon,
  FileSearchIcon,
  GlobeIcon,
  HammerIcon,
  LoaderCircleIcon,
  TerminalIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Collapsible
    className={cn("group not-prose w-full", className)}
    {...props}
  />
);

/**
 * A tool call's lifecycle, declared here rather than imported from the AI SDK.
 *
 * These components render from props; taking the SDK as a dependency for
 * three type aliases would put a whole runtime in the tree for nothing.
 */
export type ToolState =
  | "approval-requested"
  | "approval-responded"
  | "input-streaming"
  | "input-available"
  | "output-available"
  | "output-denied"
  | "output-error";

export type ToolHeaderProps = {
  title?: string;
  className?: string;
  type: string;
  state: ToolState;
  toolName?: string;
  kind?: string | null;
  expandable?: boolean;
  statusIndicator?: ReactNode;
};

const statusLabels: Record<ToolState, string> = {
  "approval-requested": "Awaiting Approval",
  "approval-responded": "Responded",
  "input-available": "Running",
  "input-streaming": "Pending",
  "output-available": "Completed",
  "output-denied": "Denied",
  "output-error": "Error",
};

const statusIcons: Record<ToolState, ReactNode> = {
  "approval-requested": <CircleIcon className="size-3 text-warning" />,
  "approval-responded": <CheckIcon className="size-3 text-primary" />,
  "input-available": <LoaderCircleIcon className="size-3 animate-spin" />,
  "input-streaming": <CircleIcon className="size-3" />,
  "output-available": <CheckIcon className="size-3 text-success" />,
  "output-denied": <XCircleIcon className="size-3 text-warning" />,
  "output-error": <XCircleIcon className="size-3 text-destructive" />,
};

const getStatusIndicator = (status: ToolState) => (
  <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
    {statusIcons[status]}
    {statusLabels[status]}
  </span>
);

function toolIcon(kind?: string | null): ReactNode {
  const className = "size-3.5 shrink-0 text-muted-foreground";
  switch (kind) {
    case "read":
    case "search": return <FileSearchIcon className={className} />;
    case "edit": return <FilePenIcon className={className} />;
    case "delete": return <Trash2Icon className={className} />;
    case "move":
    case "switch_mode": return <ArrowRightLeftIcon className={className} />;
    case "execute": return <TerminalIcon className={className} />;
    case "think": return <BrainIcon className={className} />;
    case "fetch": return <GlobeIcon className={className} />;
    default: return <HammerIcon className={className} />;
  }
}

export const ToolHeader = ({
  className,
  title,
  type,
  state,
  toolName,
  kind,
  expandable = true,
  statusIndicator,
  ...props
}: ToolHeaderProps) => {
  const derivedName =
    type === "dynamic-tool" ? toolName : type.split("-").slice(1).join("-");
  const body = (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        {toolIcon(kind)}
        <span title={title ?? derivedName} className="truncate text-xs text-muted-foreground">{title ?? derivedName}</span>
        {statusIndicator ?? getStatusIndicator(state)}
      </div>
      {expandable && (
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/tool-header:rotate-180" />
      )}
    </>
  );

  const classNames = cn(
    "group/tool-header flex min-h-7 w-full items-center justify-between gap-3 rounded px-1.5 text-sm",
    expandable && "transition-colors hover:bg-muted/40",
    className,
  );

  return expandable ? (
    <CollapsibleTrigger
      className={classNames}
      {...props}
    >
      {body}
    </CollapsibleTrigger>
  ) : (
    <div className={classNames}>{body}</div>
  );
};

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 space-y-3 rounded-md bg-muted/20 px-2.5 py-2 text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
      className
    )}
    {...props}
  />
);

/**
 * What a tool was given or gave back, as it was written: the runtime reports
 * text (`turnParts.ts`), often cut or summarised, so there is no language to
 * colour it by. The frame, and wrapping that keeps every space and line break,
 * are the application's own `pre`.
 */
export const ToolText = ({ label, text }: { label: string; text: string }) => (
  <div className="space-y-2">
    <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
      {label}
    </h4>
    <pre>
      <code className="font-mono text-sm">{text}</code>
    </pre>
  </div>
);
