import { z } from 'zod';

export const BROWSER_PAGE_ACTION = 'browser.page.use';
export const BROWSER_PAGE_READ = 'core:browser_page';

const site = z
  .number()
  .int()
  .min(1)
  .max(8)
  .optional()
  .describe('Approved site number, starting at 1. Repeat it for each command on this site.');
export const BrowserPageCommandSchema = z
  .object({
    site,
    action: z.enum(['inspect', 'follow_link', 'back', 'capture']),
    link: z
      .number()
      .int()
      .min(1)
      .max(40)
      .optional()
      .describe('Number from the last inspect, for follow_link only.'),
    cursor: z
      .string()
      .uuid()
      .optional()
      .describe('For inspect only. Copy the next_cursor from the preceding page to continue that snapshot.'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.action === 'follow_link') !== (value.link !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['link'],
        message: 'Provide a link number only for follow_link.',
      });
    }
    if (value.cursor && value.action !== 'inspect') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cursor'],
        message: 'Only inspect accepts a continuation cursor.',
      });
    }
  });

export const BROWSER_INTERACTION_ACTION = 'browser.page.interact';
const target = z.string().uuid();
const plainText = z
  .string()
  .min(1)
  .max(4000)
  .refine((value) => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value), 'Plain text only.');
const controlKind = z.enum(['click', 'insert_text']);
const occurrence = z.number().int().min(1).max(1000);
export const BrowserInteractionSchema = z.discriminatedUnion('action', [
  z.object({ site, action: z.literal('list_controls') }).strict(),
  z
    .object({
      site,
      action: z.literal('prepare'),
      label: z.string().trim().min(1).max(180),
      kind: controlKind,
      occurrence: occurrence
        .optional()
        .describe('From list_controls, only when that label and kind appear more than once.'),
    })
    .strict(),
  z.object({ site, action: z.literal('prepare_focused') }).strict(),
  z.object({ site, action: z.literal('click'), target }).strict(),
  z
    .object({
      site,
      action: z.literal('click_point'),
      capture_id: target,
      x: z.number().min(0).lt(1).describe('Horizontal fraction of the delivered image width, from the left.'),
      y: z.number().min(0).lt(1).describe('Vertical fraction of the delivered image height, from the top.'),
    })
    .strict(),
  z.object({ site, action: z.literal('insert_text'), target, text: plainText }).strict(),
  z.object({ site, action: z.literal('insert_text_and_enter'), target, text: plainText }).strict(),
]);
export type BrowserInteraction = z.infer<typeof BrowserInteractionSchema>;
export const BrowserInteractionResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('controls'),
      controls: z
        .array(
          z
            .object({
              kind: controlKind,
              label: z.string().min(1).max(180),
              occurrence: occurrence.optional(),
              focused: z.literal(true).optional(),
            })
            .strict(),
        )
        .max(60),
      truncated: z.literal(true).optional(),
    })
    .strict(),
  z.object({ status: z.literal('prepared'), target }).strict(),
  z.object({ status: z.literal('ambiguous') }).strict(),
  z.object({ status: z.literal('no_match') }).strict(),
  z.object({ status: z.literal('too_many_controls') }).strict(),
  z.object({ status: z.literal('controls_changed') }).strict(),
  z.object({ status: z.literal('target_expired') }).strict(),
  z.object({
    status: z.literal('acted'),
    receipt: z.literal('text_verified').optional().describe('Only the inserted text was verified in the target.'),
  }).strict(),
  z.object({
    status: z.literal('effect_uncertain').describe('An effect may have occurred. Inspect before taking further action.'),
    receipt: z.literal('text_verified').optional(),
  }).strict(),
  z.object({ status: z.literal('interaction_disabled') }).strict(),
]);
/** Which rule held a page back. Content-free, so the owner can be told what to change. */
export const BrowserPageStopSchema = z.enum([
  'tab_not_selected',
  'tab_in_other_use',
  'other_site',
  'embedded_page',
  'background_worker',
  'not_a_web_page',
  'load_failed',
  'popup',
  'download',
  'person_used_tab',
  'paused',
]);
const PageChanged = z
  .object({ status: z.literal('page_changed'), reason: BrowserPageStopSchema.optional() })
  .strict();
export const BrowserInteractionOutputSchema = z.union([
  PageChanged,
  BrowserInteractionResultSchema,
  z
    .object({
      status: z.enum([
        'waiting_for_browser',
        'busy',
        'timed_out',
        'disconnected',
        'unavailable',
      ]),
    })
    .strict(),
]);

export const BROWSER_CAPTURE_MAX_EDGE = 2000;
export const BROWSER_CAPTURE_MAX_BASE64 = 4 * 1024 * 1024;
const CapturedImage = z
  .object({
    mime_type: z.enum(['image/png', 'image/jpeg']),
    data: z
      .string()
      .min(1)
      .max(BROWSER_CAPTURE_MAX_BASE64)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    width: z.number().int().min(1).max(BROWSER_CAPTURE_MAX_EDGE),
    height: z.number().int().min(1).max(BROWSER_CAPTURE_MAX_EDGE),
  })
  .strict();
const captureRefusal = z.enum(['tab_not_visible', 'page_unstable', 'cannot_mask', 'capture_failed']);
export const BrowserCaptureRefusalSchema = z.enum([...captureRefusal.options, 'host_update_required']);

const Page = z
  .object({
    title: z.string().max(240),
    text: z.string().max(12_000),
    next_cursor: z.string().uuid().optional(),
    truncated: z.literal(true).optional().describe('The captured text reached the Host limit.'),
    links: z
      .array(z.object({ number: z.number().int().min(1).max(40), label: z.string().max(180) }).strict())
      .max(40),
  })
  .strict();

export const BrowserPageResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('page'), page: Page }).strict(),
  z.object({ status: z.literal('navigated') }).strict(),
  PageChanged,
  z.object({ status: z.literal('unavailable') }).strict(),
  z
    .object({
      status: z.literal('image'),
      image: CapturedImage,
      masked: z.number().int().min(0).max(10_000),
      capture_id: target.optional(),
    })
    .strict(),
  z.object({ status: z.literal('capture_refused'), reason: captureRefusal }).strict(),
]);

export const BrowserPageOutputSchema = z.union([
  BrowserPageResultSchema,
  z.object({ status: z.literal('capture_refused'), reason: BrowserCaptureRefusalSchema }).strict(),
  z.object({ status: z.enum(['waiting_for_browser', 'busy', 'timed_out', 'disconnected']) }).strict(),
]);

/**
 * What the Agent reads after its Host saved a captured image as a private file of this Run (removed when the
 * Run's tool bridge closes). The Host replaces `image` with this; the bytes never reach command output.
 */
export const BrowserCaptureFileSchema = z
  .object({
    path: z.string().min(1).max(4096),
    mime_type: CapturedImage.shape.mime_type,
    width: CapturedImage.shape.width,
    height: CapturedImage.shape.height,
  })
  .strict();
/** Host capability: Run tool responses carrying a captured image are saved as private files (see above). */
export const HOST_RUN_TOOL_IMAGE_FILES = 'run_tool_image_files';
/** Additional Host capability: the private image response preserves its optional point-click handle. */
export const HOST_RUN_TOOL_CAPTURE_POINT = 'run_tool_capture_point';

export type BrowserPageCommand = z.infer<typeof BrowserPageCommandSchema>;
export type BrowserPageResult = z.infer<typeof BrowserPageResultSchema>;
export type BrowserPageOutput = z.infer<typeof BrowserPageOutputSchema>;
const channel = z.enum(['chrome', 'msedge', 'wsl-chrome', 'wsl-msedge']);
const origin = z
  .string()
  .max(255)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && value === url.origin;
    } catch {
      return false;
    }
  });
const startPath = z.string().max(2048).refine((path) => {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\#\s]/u.test(path)) return false;
  const url = new URL(path, 'https://example.invalid');
  return url.origin === 'https://example.invalid' && path === url.pathname + url.search;
});
export const BrowserSettingsSchema = z
  .object({
    browser: channel,
    origin,
    start_path: startPath.optional(),
    existing_tab: z.boolean().optional(),
    forms: z.boolean().optional(),
    sites: z
      .array(z.object({ origin, browser: channel, start_path: startPath.optional() }).strict())
      .max(7)
      .optional(),
    retain: z.boolean().optional(),
    launch_browser: z.boolean().optional(),
    summary: z.boolean().optional(),
    shared_controls: z.array(z.string().trim().min(1).max(180)).max(20).optional(),
    automation_id: target.optional(),
    catch_up_minutes: z.number().int().min(1).max(1440).optional(),
    task_scope: z.boolean().optional(),
    /** Set by the server on a Project grant; never sent to a Host. */
    project_scope: z.boolean().optional(),
    edit: z.boolean(),
    capture: z.boolean(),
    navigate: z.boolean(),
    unknown_effects: z.boolean(),
    share_counts: z.boolean(),
    scheduled: z.boolean().optional(),
    delegated: z.boolean().optional(),
  })
  .strict()
  .refine((s) => !s.forms || s.navigate && s.unknown_effects, 'Forms require navigation and effect consent')
  .refine((s) => !s.existing_tab || (
    !s.start_path && !s.sites?.length && !s.launch_browser && !s.scheduled && !s.delegated &&
    !s.share_counts && !s.summary
  ), 'Existing tabs require single-site private consent and local selection');
export type BrowserSettings = z.infer<typeof BrowserSettingsSchema>;
export const BrowserManagementSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('grant'),
      host_id: target,
      agent_id: target,
      run_id: target.nullable(),
      task_id: target.optional(),
      /** The owner's own conversations in this Project receive the page itself. */
      project_id: target.optional(),
      settings: BrowserSettingsSchema,
    })
    .strict(),
  z.object({ action: z.enum(['pause', 'resume', 'takeover', 'revoke']), id: target }).strict(),
  z
    .object({ action: z.enum(['connect', 'disconnect', 'monitor']), host_id: target, browser: channel })
    .strict(),
  z.object({ action: z.literal('detect'), host_id: target }).strict(),
]);
export type BrowserManagement = z.infer<typeof BrowserManagementSchema>;
export const BrowserRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('detect'), host: target }).strict(),
  z.object({ kind: z.enum(['connect', 'disconnect', 'monitor']), host: target, browser: channel }).strict(),
  z
    .object({
      kind: z.enum(['stop', 'pause', 'resume', 'finish']),
      host: target,
      grant: target,
      revision: z.number().int().positive().optional(),
      task: target.optional(),
      launch: target.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('execute'),
      host: target,
      grant: target,
      task: target,
      agent: target,
      launch: target,
      parent_grant: target.optional(),
      revision: z.number().int().positive().optional(),
      parent_revision: z.number().int().positive().optional(),
      expires: z.number().int(),
      settings: BrowserSettingsSchema,
      summary: z.boolean(),
      command: z.union([BrowserPageCommandSchema, BrowserInteractionSchema]),
    })
    .strict(),
]);
export type BrowserRequest = z.infer<typeof BrowserRequestSchema>;
export const BrowserReplySchema = z.union([
  BrowserPageOutputSchema,
  BrowserInteractionOutputSchema,
  z
    .object({
      status: z.enum(['connected', 'connecting']),
      active: z.number().int().nonnegative(),
      paused: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ status: z.literal('detected'), browsers: z.array(channel).max(4) }).strict(),
  z.object({ status: z.enum(['resumed', 'authorization_resumed', 'released', 'resume_refused']) }).strict(),
]);
export type BrowserReply = z.infer<typeof BrowserReplySchema>;
export interface BrowserConnectorState {
  hosts: { id: string; name: string; online: boolean }[];
  agents: { id: string; name: string; space_id?: string }[];
  projects?: { id: string; name: string; space_id: string }[];
  automations?: { id: string; name: string; agent_id: string }[];
  tasks?: { id: string; title: string; private_tab?: boolean }[];
  runs: { id: string; agent_id: string; created_at: string; private_tab?: boolean }[];
  grants: {
    id: string;
    host_id: string;
    agent_id: string;
    task_key: string;
    paused: boolean;
    settings: BrowserSettings;
  }[];
}

// The client cannot classify the effect of a control, even when it has a familiar name.
export function browserAllows(
  settings: BrowserSettings,
  action: BrowserInteraction['action'] | BrowserPageCommand['action'],
  summary: boolean,
) {
  if (summary) {
    if (!settings.share_counts) return false;
    if (action === 'inspect') return true;
    if (!settings.summary || action === 'capture' || action === 'click_point' || action === 'prepare_focused')
      return false;
    if (action !== 'follow_link' && action !== 'back' && !settings.shared_controls?.length) return false;
  }
  switch (action) {
    case 'inspect':
      return true;
    case 'capture':
      return settings.capture;
    case 'follow_link':
    case 'back':
      return settings.navigate;
    case 'insert_text':
      return settings.edit;
    case 'insert_text_and_enter':
      return settings.edit && settings.unknown_effects;
    case 'click_point':
      return settings.capture && settings.unknown_effects;
    case 'click':
      return settings.unknown_effects;
    case 'list_controls':
    case 'prepare':
    case 'prepare_focused':
      return settings.edit || settings.unknown_effects;
  }
}
