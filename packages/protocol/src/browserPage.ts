import { z } from 'zod';

export const BROWSER_PAGE_ACTION = 'browser.page.use';
export const BROWSER_PAGE_EXCHANGE = '/api/v1/browser-page/exchange';
export const BROWSER_PAGE_READ = 'core:browser_page';

export const BrowserPageCommandSchema = z.object({
  // Extension 0.8.0: capture the shared tab's visible area as an image, with sensitive fields blacked out.
  action: z.enum(['inspect', 'follow_link', 'back', 'capture']),
  link: z.number().int().min(1).max(40).optional().describe('Number from the last inspect, for follow_link only.'),
  cursor: z.string().uuid().optional().describe('For inspect only. Copy the next_cursor from the preceding page to continue that snapshot.'),
}).strict().superRefine((value, ctx) => {
  if ((value.action === 'follow_link') !== (value.link !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link'], message: 'Provide a link number only for follow_link.' });
  }
  if (value.cursor && value.action !== 'inspect') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cursor'], message: 'Only inspect accepts a continuation cursor.' });
  }
});

export const BROWSER_INTERACTION_ACTION = 'browser.page.interact';
const target = z.string().uuid();
const plainText = z.string().min(1).max(4000).refine(value => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value), 'Plain text only.');
const controlKind = z.enum(['click', 'insert_text']);
// A document-order position among a label's candidates, up to the extension's 1,000-node scan limit: the focused
// control is listed first, so a returned occurrence can exceed the 60-item list.
const occurrence = z.number().int().min(1).max(1000);
export const BrowserInteractionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list_controls') }).strict(),
  z.object({ action: z.literal('prepare'), label: z.string().trim().min(1).max(180), kind: controlKind,
    occurrence: occurrence.optional().describe('From list_controls, only when that label and kind appear more than once.') }).strict(),
  // Extension 0.7.0: the page's focused, eligible text field, without its name.
  z.object({ action: z.literal('prepare_focused') }).strict(),
  z.object({ action: z.literal('click'), target }).strict(),
  z.object({ action: z.literal('insert_text'), target, text: plainText }).strict(),
  // Extension 0.7.0: insert into a prepared text target, then one untrusted Enter on that same field.
  z.object({ action: z.literal('insert_text_and_enter'), target, text: plainText }).strict(),
]);
export type BrowserInteraction = z.infer<typeof BrowserInteractionSchema>;
export const BrowserInteractionResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('controls'),
    controls: z.array(z.object({ kind: controlKind, label: z.string().min(1).max(180), occurrence: occurrence.optional(),
      // Extension 0.7.0 with servers that advertise supports_focused_field.
      focused: z.literal(true).optional() }).strict()).max(60),
    truncated: z.literal(true).optional() }).strict(),
  z.object({ status: z.literal('prepared'), target }).strict(),
  z.object({ status: z.literal('ambiguous') }).strict(),
  // Extension 0.6.1 with servers that advertise supports_interaction_feedback; older pairs use page_changed.
  z.object({ status: z.literal('no_match') }).strict(),
  z.object({ status: z.literal('too_many_controls') }).strict(),
  z.object({ status: z.literal('controls_changed') }).strict(),
  z.object({ status: z.literal('target_expired') }).strict(),
  z.object({ status: z.literal('acted') }).strict(),
  z.object({ status: z.literal('interaction_disabled') }).strict(),
]);
export const BrowserInteractionOutputSchema = z.union([BrowserInteractionResultSchema,
  z.object({status: z.enum(['waiting_for_browser','busy','timed_out','disconnected','page_changed','unavailable'])}).strict(),
]);

// The extension's capture limits: a long edge of at most 2,000 pixels and at most 4 MiB of base64.
export const BROWSER_CAPTURE_MAX_EDGE = 2000;
export const BROWSER_CAPTURE_MAX_BASE64 = 4 * 1024 * 1024;
const CapturedImage = z.object({
  mime_type: z.enum(['image/png', 'image/jpeg']),
  data: z.string().min(1).max(BROWSER_CAPTURE_MAX_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  width: z.number().int().min(1).max(BROWSER_CAPTURE_MAX_EDGE),
  height: z.number().int().min(1).max(BROWSER_CAPTURE_MAX_EDGE),
}).strict();
/**
 * Why a capture was refused. tab_not_visible: the browser did not render the shared tab for the capture, or it was
 * hidden during the capture (extensions before 0.9.0: the tab was not the visible tab of its window). page_unstable: the address, document, scroll, layout or masked fields changed during the
 * capture, or the captured frame did not show the masks the extension painted for it. cannot_mask: the page could not be scanned completely for fields to black out. capture_failed: the
 * browser did not capture or the image did not match the viewport. extension_update_required: the extension
 * predates capture. host_update_required: the Run's Host cannot hand the image to the Agent as a private file.
 */
const captureRefusal = z.enum(['tab_not_visible', 'page_unstable', 'cannot_mask', 'capture_failed']);
export const BrowserCaptureRefusalSchema = z.enum([...captureRefusal.options, 'extension_update_required', 'host_update_required']);

const Page = z.object({
  title: z.string().max(240),
  text: z.string().max(12_000),
  next_cursor: z.string().uuid().optional(),
  truncated: z.literal(true).optional().describe('The captured text reached the extension limit.'),
  links: z.array(z.object({ number: z.number().int().min(1).max(40), label: z.string().max(180) }).strict()).max(40),
}).strict();

export const BrowserPageResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('page'), page: Page }).strict(),
  z.object({ status: z.literal('navigated') }).strict(),
  z.object({ status: z.literal('page_changed') }).strict(),
  z.object({ status: z.literal('unavailable') }).strict(),
  // Extension 0.8.2 with servers that advertise supports_masked_capture. `masked` counts the blacked-out regions.
  z.object({ status: z.literal('image'), image: CapturedImage, masked: z.number().int().min(0).max(10_000) }).strict(),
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
export const BrowserCaptureFileSchema = z.object({
  path: z.string().min(1).max(4096),
  mime_type: CapturedImage.shape.mime_type,
  width: CapturedImage.shape.width,
  height: CapturedImage.shape.height,
}).strict();
/** Host capability: Run tool responses carrying a captured image are saved as private files (see above). */
export const HOST_RUN_TOOL_IMAGE_FILES = 'run_tool_image_files';

export const BrowserPageExchangeSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  origin: z.string().max(255),
  tab_id: z.string().uuid(),
  select: z.literal(true).optional(),
  interactive: z.literal(true).optional(),
  // Extension 0.7.0 on polls after the server advertised supports_focused_field_poll. A server that advertises only
  // supports_focused_field (741a96907) rejects this field, so the two are negotiated separately.
  focused_field: z.literal(true).optional(),
  // Extension 0.8.0/0.8.1 on polls after the server advertised supports_capture; older servers reject it. Accepted so
  // those extensions keep polling, but such a poll no longer receives a capture (their masks are not frame-verified).
  capture: z.literal(true).optional(),
  // Extension 0.8.2 on polls after the server advertised supports_masked_capture: captures checked against the
  // painted frame (marker and masks, each within ceil(device scale) + 1 device pixels of a drawn edge unchecked).
  // Only such a poll receives a capture.
  masked_capture: z.literal(true).optional(),
  disconnect: z.literal(true).optional(),
  result: z.object({ id: z.string().uuid(), outcome: z.union([BrowserPageResultSchema, BrowserInteractionResultSchema]) }).strict().optional(),
}).strict();

export type BrowserPageCommand = z.infer<typeof BrowserPageCommandSchema>;
export type BrowserPageResult = z.infer<typeof BrowserPageResultSchema>;
export type BrowserPageOutput = z.infer<typeof BrowserPageOutputSchema>;
export type BrowserPageExchange = z.infer<typeof BrowserPageExchangeSchema>;

export interface BrowserConnectorState {
  paired: boolean;
  pairing: boolean;
  tab_origin: string | null;
  share_id?: string | null;
}
