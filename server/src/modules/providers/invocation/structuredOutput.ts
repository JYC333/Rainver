import { normalizeGatewayShapes, normalizeNullableNearMisses, validateStructuredOutput } from "../../runs/structuredOutputValidation.js";
import { isRecord } from "../../routeUtils/values.js";
import { type StructuredOutputDiagnostics, ProviderInvocationError } from "./invocationError.js";

export interface ProviderStructuredOutput {
  type: "json_schema";
  schema_id: string;
  schema: Record<string, unknown>;
  strict?: boolean;
  stage?: string;
}

function diagnosticSummary(diagnostics: StructuredOutputDiagnostics | undefined): string {
  if (!diagnostics || Object.keys(diagnostics).length === 0) return "";
  return Object.entries(diagnostics)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
    .join("; ");
}

type StructuredOutputNormalization =
  | "none"
  | "reasoning_envelope"
  | "json_fence"
  | "embedded_json_fence"
  | "json_slice";

/**
 * Reasoning models wrap the contractual JSON in transport noise in several
 * combinable ways: a provider-specific `<think>...</think>` envelope, a
 * markdown code fence, and/or surrounding prose ("Here is the result: {...}
 * Let me know."). None of that noise is part of the structured-output
 * contract, so produce extraction candidates in decreasing strictness; the
 * caller takes the first one that parses as JSON. Schema validation remains
 * the real contract gate, so liberal extraction here cannot let a
 * non-conforming payload through.
 */
function structuredOutputCandidates(text: string): Array<{
  text: string;
  normalization: StructuredOutputNormalization;
}> {
  const trimmed = text.trim();
  const withoutReasoning = trimmed
    .replace(/^<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>\s*/i, "")
    .trim();
  const base = withoutReasoning;
  const baseNormalization: StructuredOutputNormalization = base === trimmed ? "none" : "reasoning_envelope";
  const candidates: Array<{ text: string; normalization: StructuredOutputNormalization }> = [
    { text: base, normalization: baseNormalization },
  ];
  const fenced = base.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) {
    candidates.push({ text: fenced[1]!.trim(), normalization: "json_fence" });
  } else {
    const embedded = base.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (embedded) candidates.push({ text: embedded[1]!.trim(), normalization: "embedded_json_fence" });
  }
  for (const slice of balancedJsonSlices(base)) {
    if (candidates.every((candidate) => candidate.text !== slice)) {
      candidates.push({ text: slice, normalization: "json_slice" });
    }
  }
  return candidates;
}

function balancedJsonSlices(text: string): string[] {
  const slices: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const opening = text[start];
    if (opening !== "{" && opening !== "[") continue;
    const end = balancedJsonEnd(text, start);
    if (end === null) continue;
    const slice = text.slice(start, end).trim();
    if (slice && !slices.includes(slice)) slices.push(slice);
  }
  return slices;
}

function balancedJsonEnd(text: string, start: number): number | null {
  const opening = text[start];
  if (opening !== "{" && opening !== "[") return null;
  const stack: string[] = [opening];
  let inString = false;
  let escaped = false;

  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      stack.push(character);
      continue;
    }
    if (character !== "}" && character !== "]") continue;
    const expectedOpening = character === "}" ? "{" : "[";
    if (stack.at(-1) !== expectedOpening) return null;
    stack.pop();
    if (stack.length === 0) return index + 1;
  }
  return null;
}

function withResponseText(error: ProviderInvocationError, text: string): ProviderInvocationError {
  if (error.responseText !== undefined) return error;
  return new ProviderInvocationError(error.statusCode, error.message, error.resilience, error.code, error.diagnostics, text);
}

function structuredOutputFromValue(
  value: unknown,
  outputFormat: ProviderStructuredOutput,
  diagnostics?: StructuredOutputDiagnostics,
): Record<string, unknown> {
  if (isRecord(value)) {
    const schemaError = validateStructuredOutput(value, outputFormat);
    if (!schemaError) return value;
    const attempts: Record<string, unknown>[] = [];
    const push = (candidate: unknown) => { if (isRecord(candidate)) attempts.push(candidate); };
    const expand = (candidate: Record<string, unknown>) => {
      const unwrapped = unwrapTextNodes(candidate);
      if (unwrapped.changed) push(unwrapped.value);
      const base = unwrapped.changed && isRecord(unwrapped.value) ? unwrapped.value : candidate;
      const nullNormalized = normalizeNullableNearMisses(base, outputFormat.schema);
      if (nullNormalized.changed) push(nullNormalized.value);
      const gatewayBase = nullNormalized.changed && isRecord(nullNormalized.value) ? nullNormalized.value : base;
      const gatewayNormalized = normalizeGatewayShapes(gatewayBase, outputFormat.schema);
      if (gatewayNormalized.changed) push(gatewayNormalized.value);
    };
    expand(value);
    // Tool-call gateways sometimes nest the payload one level deep under the
    // tool/schema name (observed with MiniMax-M3 forced tool calls). Peel
    // single-key object wrappers, at most two levels, and revalidate.
    let wrapper: Record<string, unknown> = value;
    for (let depth = 0; depth < 2; depth += 1) {
      const keys = Object.keys(wrapper);
      if (keys.length !== 1) break;
      const inner = wrapper[keys[0]!];
      if (!isRecord(inner)) break;
      push(inner);
      expand(inner);
      wrapper = inner;
    }
    for (const attempt of attempts) {
      if (!validateStructuredOutput(attempt, outputFormat)) return attempt;
    }
    const details = {
      json_top_level_keys: Object.keys(value).slice(0, 12).join("|") || "none",
      ...(diagnostics ?? {}),
    };
    throw new ProviderInvocationError(
      502,
      `Provider returned structured output that failed schema '${outputFormat.schema_id}' at ${schemaError}${diagnosticSummary(details) ? ` (${diagnosticSummary(details)})` : ""}`,
      { failure_class: "permanent", actions: ["fail"] },
      "structured_output_invalid",
      details,
    );
  }
  const valueType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const details = { value_type: valueType, ...(diagnostics ?? {}) };
  throw new ProviderInvocationError(
    502,
    `Provider returned invalid structured output for schema '${outputFormat.schema_id}' (${diagnosticSummary(details)})`,
    { failure_class: "permanent", actions: ["fail"] },
    "structured_output_invalid",
    details,
  );
}

/**
 * XML-to-JSON tool-call gateways (observed with MiniMax's OpenAI-compatible
 * layer) represent a string the model emitted where the schema expects an
 * object as a single-key text node: {"$text": "<json-encoded payload>"}.
 * Recursively replace exact {"$text": string} nodes with the parsed payload
 * (or the raw string when it is not JSON) so schema validation sees the value
 * the model intended. Objects with any other keys are never touched.
 */
function unwrapTextNodes(value: unknown): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const result = unwrapTextNodes(item);
      changed = changed || result.changed;
      return result.value;
    });
    return { value: changed ? items : value, changed };
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === "$text" && typeof record.$text === "string") {
      try {
        return { value: unwrapTextNodes(JSON.parse(record.$text)).value, changed: true };
      } catch {
        return { value: record.$text, changed: true };
      }
    }
    let changed = false;
    const entries = Object.entries(record).map(([key, item]) => {
      const result = unwrapTextNodes(item);
      changed = changed || result.changed;
      return [key, result.value] as const;
    });
    return { value: changed ? Object.fromEntries(entries) : value, changed };
  }
  return { value, changed: false };
}

export function structuredOutputFromText(
  text: unknown,
  outputFormat: ProviderStructuredOutput,
  diagnostics?: StructuredOutputDiagnostics,
): Record<string, unknown> {
  if (typeof text !== "string") {
    return structuredOutputFromValue(text, outputFormat, {
      response_kind: "non_text_content",
      content_type: text === null ? "null" : Array.isArray(text) ? "array" : typeof text,
      ...(diagnostics ?? {}),
    });
  }
  const candidates = structuredOutputCandidates(text);
  const diagnosticsFor = (candidate: { text: string; normalization: StructuredOutputNormalization }) => ({
    response_kind: candidate.text ? "text" : "empty_text",
    content_length: text.length,
    normalized_length: candidate.text.length,
    first_non_whitespace: text.trim()[0] ?? "none",
    last_non_whitespace: text.trim().at(-1) ?? "none",
    normalization: candidate.normalization,
    ...(diagnostics ?? {}),
  }) satisfies StructuredOutputDiagnostics;
  let firstSchemaError: ProviderInvocationError | null = null;
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate.text);
    } catch {
      continue;
    }
    try {
      return structuredOutputFromValue(value, outputFormat, {
        ...diagnosticsFor(candidate),
        parse_result: "valid_json",
        json_value_type: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
      });
    } catch (error) {
      if (error instanceof ProviderInvocationError && error.code === "structured_output_invalid") {
        firstSchemaError ??= withResponseText(error, text);
        continue;
      }
      throw error;
    }
  }
  if (firstSchemaError) throw firstSchemaError;
  throw invalidStructuredOutputError(outputFormat.schema_id, {
    ...diagnosticsFor(candidates[0]!),
    candidate_normalizations: candidates.map((candidate) => candidate.normalization).join(","),
    parse_result: "invalid_json",
  });
}

function invalidStructuredOutputError(
  schemaId: string,
  diagnostics?: StructuredOutputDiagnostics,
): ProviderInvocationError {
  return new ProviderInvocationError(
    502,
    `Provider returned invalid structured output for schema '${schemaId}'${diagnosticSummary(diagnostics) ? ` (${diagnosticSummary(diagnostics)})` : ""}`,
    { failure_class: "permanent", actions: ["fail"] },
    "structured_output_invalid",
    diagnostics,
  );
}
