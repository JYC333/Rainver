/**
 * The one declaration of which CLI runtimes have a subscription quota reader,
 * shared by the control plane and the Host daemon (`modules/hosts.md`,
 * "Subscription quota").
 *
 * Three things stay distinct:
 * - the **runtime** (`runtime_key`): what a Host installs and runs;
 * - the **probe**: the Host-side reader that measures one installation's own
 *   login (`packages/host-daemon/src/usageProbe.ts` dispatches on it);
 * - the **billing account** (`billing_product`): whose subscription the
 *   reading belongs to, which names a Usage pool the probe could not identify.
 *
 * A runtime absent here has no reader: it is never probed, never enters a
 * quota pool or a Room admission decision, and the Usage page lists its
 * installed copies as unsupported. Adding one means a reviewed, trusted quota
 * source for that CLI's own login — never a ModelProvider API key, a browser
 * session or another runtime's credential. MiniMax Code is deliberately
 * absent: its CLI login exposes no documented quota interface.
 *
 * The wire stays keyed by `runtime_key`, so a Host and a control plane of
 * different versions still agree on every runtime both of them know.
 */
export type SubscriptionUsageProbeKind =
  | "claude_oauth_usage"
  | "codex_app_server"
  | "antigravity_status_line"
  | "cursor_usage_summary";

export type SubscriptionBillingProduct = "claude" | "codex" | "antigravity" | "cursor";

export interface SubscriptionUsageProbeSpec {
  probe: SubscriptionUsageProbeKind;
  billing_product: SubscriptionBillingProduct;
  /** Product name of the billing account, for pool labels. */
  billing_name: string;
  /**
   * How a reading takes part in Room quota admission:
   * - `readings_and_refusals`: cached readings and this login's own CLI
   *   refusals hold Agent-triggered turns at the reserve line;
   * - `readings`: readings only; a refusal stays with the interrupted Run
   *   (its windows are model-scoped);
   * - `display`: shown and refreshed, never an admission input.
   */
  admission: "readings_and_refusals" | "readings" | "display";
  /** An explicit refresh may recheck a login the vendor rejected earlier. */
  force_refresh?: true;
  /**
   * The vendor reports model-scoped windows (`seven_day_<model>`) that a probe
   * or a finished Run may omit; the cache keeps them until they reset.
   */
  model_windows?: "retain";
}

export const SUBSCRIPTION_USAGE_PROBES = {
  claude_code: {
    probe: "claude_oauth_usage", billing_product: "claude", billing_name: "Claude",
    admission: "readings_and_refusals", force_refresh: true, model_windows: "retain",
  },
  codex_cli: {
    probe: "codex_app_server", billing_product: "codex", billing_name: "Codex",
    admission: "readings_and_refusals",
  },
  acp_antigravity_acp: {
    probe: "antigravity_status_line", billing_product: "antigravity", billing_name: "Antigravity",
    admission: "readings",
  },
  acp_cursor: {
    probe: "cursor_usage_summary", billing_product: "cursor", billing_name: "Cursor",
    admission: "display",
  },
} as const satisfies Readonly<Record<string, SubscriptionUsageProbeSpec>>;

export type SubscriptionUsageRuntimeKey = keyof typeof SUBSCRIPTION_USAGE_PROBES;

/** The reader declared for a runtime, or null when it has none. */
export function subscriptionUsageProbe(runtimeKey: string): SubscriptionUsageProbeSpec | null {
  return Object.prototype.hasOwnProperty.call(SUBSCRIPTION_USAGE_PROBES, runtimeKey)
    ? SUBSCRIPTION_USAGE_PROBES[runtimeKey as SubscriptionUsageRuntimeKey]
    : null;
}

/** The product name of a billing account, or null for a product no reader declares. */
export function subscriptionBillingName(product: string | null | undefined): string | null {
  return Object.values(SUBSCRIPTION_USAGE_PROBES).find(spec => spec.billing_product === product)?.billing_name ?? null;
}
