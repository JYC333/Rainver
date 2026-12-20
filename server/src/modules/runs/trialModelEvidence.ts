import type { ProviderProxyTrialEvent } from "../providers/proxy/generationEvidence.js";

/** `unknown`: the two names neither agree nor plainly name different models. */
export type ModelComparison = "same" | "different" | "unknown";

/** The models a Claude Code picker alias stands for. */
const CLAUDE_FAMILIES = new Set(["opus", "sonnet", "haiku", "fable"]);
const ANTHROPIC = "anthropic";
/** The full date of a build, at the end of a name. */
const DATED_BUILD = /[-@]20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/;

function parts(model: string): { vendor: string | null; name: string } {
  const value = model.trim().toLowerCase().replace(/\[1m\]$/, "");
  const at = value.lastIndexOf("/");
  // Anthropic publishes `…-4-0` as another name for the dated Claude 4 builds.
  return { vendor: at > 0 ? value.slice(0, at) : null, name: value.slice(at + 1).replace(/^(claude-(?:opus|sonnet)-4)[-.]0(?=$|[-@]20)/, "$1") };
}

/**
 * Whether the model that answered is the one asked for. A service may add its
 * vendor prefix or the full date of a build; `-latest`, `:latest`, `:free` and
 * Claude Code's own picker names are the other names accepted. A further
 * number is another model: `claude-sonnet-4-5` is not `claude-sonnet-4`.
 * Names that differ only in punctuation, or in a date or suffix one of them
 * leaves out, are neither. Two vendors' copies of one model are never called the
 * same; two vendors naming plainly different models are different. A Claude
 * name without a prefix is Anthropic's, whoever was asked for it.
 */
export function compareModels(asked: string, answered: string, runtimeKey?: string): ModelComparison {
  const a = parts(asked);
  const b = parts(answered);
  const claude = dashed(a.name).startsWith("claude-");
  if (runtimeKey === "claude_code" && a.vendor === null && !claude) {
    if (!CLAUDE_FAMILIES.has(a.name)) return "unknown";
    if (!new RegExp(`^claude-(?:[\\d-]+-)?${a.name}(?:-|$)`).test(dashed(b.name))) return "different";
    return b.vendor === null || b.vendor === ANTHROPIC ? "same" : "unknown";
  }
  const vendor = a.vendor ?? (claude ? ANTHROPIC : null);
  const names = compareNames(a.name, b.name);
  return !vendor || !b.vendor || vendor === b.vendor || names === "different" ? names : "unknown";
}

const dashed = (name: string) => name.replace(/[._]/g, "-");

/** A name without its suffixes, build and punctuation, and what was set aside. */
function split(name: string): { model: string; date: string | null; stamp: string | null; moving: boolean } {
  let rest = name;
  let date: string | null = null;
  let stamp: string | null = null;
  let moving = false;
  for (;;) {
    const suffix: RegExpExecArray | null = /(?::free|[-:]latest)$/.exec(dashed(rest));
    const build: RegExpExecArray | null = suffix || date || stamp ? null : DATED_BUILD.exec(dashed(rest));
    // `x-4.100` is a version; only `x-4-100` may be a stamp.
    const stamped: RegExpExecArray | null = suffix || build || date || stamp ? null : /[-_]\d{3,4}$/.exec(rest);
    const cut: RegExpExecArray | null = suffix ?? build ?? stamped;
    if (!cut) break;
    if (suffix) moving ||= suffix[0] !== ":free";
    else if (build) date = build[0].replace(/\D/g, "");
    else stamp = cut[0].slice(1);
    rest = rest.slice(0, cut.index);
  }
  const model = dashed(rest).replace(/^(claude-(?:opus|sonnet)-4)-0$/, "$1").replaceAll("-", "");
  return { model, date, stamp, moving };
}

/**
 * Names that do not match as written are different only when the models still
 * differ with punctuation, dates and suffixes set aside on both sides, or when
 * both name a build and the builds differ. This never makes two names the same.
 */
function compareNames(asked: string, answered: string): ModelComparison {
  const names = matchNames(asked, answered);
  if (names !== "different") return names;
  const a = split(asked);
  const b = split(answered);
  // `-latest` stands for whichever build is newest, under whatever name.
  if (a.moving) return "unknown";
  const differ = (x: string | null, y: string | null) => x !== null && y !== null && x !== y;
  // `x-4.100` and `x-4-100` are one name, though only the second may carry a stamp.
  const alike = a.model === b.model || a.model + (a.stamp ?? "") === b.model + (b.stamp ?? "");
  return !alike || differ(a.date, b.date) || differ(a.stamp, b.stamp) ? "different" : "unknown";
}

function matchNames(asked: string, answered: string): ModelComparison {
  const answer = answered.replace(/:latest$/, "");
  const base = asked.replace(/:free$|[-:]latest$/, "");
  if (answer === asked || answer === base) return "same";
  if (answer.startsWith(base)) {
    const rest = answer.slice(base.length);
    if (DATED_BUILD.exec(rest)?.index === 0) return "same";
    // A build stamp such as `-0613` or `-001` is neither a full date nor plainly a different model.
    if (/^-\d{3,4}$/.test(rest) || rest === ":free") return "unknown";
  }
  return "different";
}

export interface ModelEvidence { verdict: "confirmed" | "replaced" | "unconfirmed"; model: string | null }

type Generation = Extract<ProviderProxyTrialEvent, { kind: "generated" }>;

/**
 * A bound reply counts only when the service itself finished an answer that
 * contains it and named the chosen model there. Every answer on the lease was
 * asked of that model, so one naming another is a replacement.
 */
export function boundModelEvidence(asked: string, reply: string, events: readonly ProviderProxyTrialEvent[]): ModelEvidence {
  const generations = events.filter((event): event is Generation => event.kind === "generated");
  const other = generations.flatMap((event) => event.models).find((model) => compareModels(asked, model) === "different");
  if (other) return { verdict: "replaced", model: other };
  // Nothing was asked of the service at all: the reply came from somewhere else.
  if (!events.some((event) => event.kind === "sent")) return { verdict: "replaced", model: null };
  const flat = (value: string) => value.replace(/\s+/g, " ").trim();
  const written = generations.filter((event) => flat(event.text).includes(flat(reply)));
  const model = written.at(-1)?.models.at(-1) ?? null;
  const confirmed = written.length > 0 && written.every((event) => event.models.length > 0 && event.models.every((name) => compareModels(asked, name) === "same"));
  return { verdict: confirmed ? "confirmed" : "unconfirmed", model };
}

/**
 * A native reply counts only when the runtime passed on the model its vendor
 * named for that answer (`answer_models`). The selected option and Codex's
 * usage rows repeat what was configured and are not used.
 */
export function nativeModelEvidence(runtimeKey: string, asked: string | null, answered: readonly string[]): ModelEvidence {
  const model = answered.at(-1) ?? null;
  if (!model) return { verdict: "unconfirmed", model: null };
  // The runtime's own default names no model to compare with.
  if (asked === null || asked === "default") return { verdict: answered.length === 1 ? "confirmed" : "unconfirmed", model };
  const verdicts = answered.map((name) => compareModels(asked, name, runtimeKey));
  const other = verdicts.indexOf("different");
  if (other >= 0) return { verdict: "replaced", model: answered[other]! };
  return { verdict: verdicts.every((verdict) => verdict === "same") ? "confirmed" : "unconfirmed", model };
}
