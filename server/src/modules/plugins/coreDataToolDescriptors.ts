import type { PluginToolPin } from '@rainver/protocol';
import { GMAIL_DIGEST_READ_ACTION } from '../systemActions/gmailDigestToolAllowance.js';

export const GMAIL_CONSENT_ID = 'core:gmail';
export const GMAIL_DIGEST_CONSENT_ID = 'core:gmail_digest';

export interface CoreDataToolDescriptor {
  /** `plugin_data_grants.plugin_id` and the taint's `plugin_id`. */
  consentId: string;
  name: string;
  pin: PluginToolPin;
  /** The one ADR 0030 scenario whose Runs this tool's consent admits. */
  origin: 'manual' | 'scheduled';
  /**
   * Bound to the consent's Project instead of to an isolated launch and an owner-only audience: no isolation
   * proof is required, and a shared audience is admitted only while every reader reads that Project.
   */
  projectBound: true;
}

export const gmailReadDescriptor = {
  consentId: GMAIL_CONSENT_ID,
  name: 'Gmail',
  pin: {action_id: 'source.gmail.mail.read', action_version: 1, data_class: 'sensitive', side_effects: 'none', gate_class: null},
  origin: 'manual',
  projectBound: true,
} as const satisfies CoreDataToolDescriptor;

export const gmailDigestDescriptor = {
  consentId: GMAIL_DIGEST_CONSENT_ID,
  name: 'Gmail digest',
  pin: {action_id: GMAIL_DIGEST_READ_ACTION, action_version: 1, data_class: 'sensitive', side_effects: 'none', gate_class: null},
  origin: 'scheduled',
  projectBound: true,
} as const satisfies CoreDataToolDescriptor;

const descriptors: readonly CoreDataToolDescriptor[] = [gmailReadDescriptor, gmailDigestDescriptor];

export function coreDataToolActionIds(): string[] {
  return descriptors.map(tool => tool.pin.action_id);
}

export function coreDataToolDescriptor(actionId: string): CoreDataToolDescriptor | undefined {
  return descriptors.find(tool => tool.pin.action_id === actionId);
}

export function coreDataToolConsentDescriptor(consentId: string): CoreDataToolDescriptor | undefined {
  return descriptors.find(tool => tool.consentId === consentId);
}

/** Consent ids of the Project-bound core tools: their reads stay in the Project and require no isolated launch. */
export function projectBoundConsentIds(): string[] {
  return descriptors.filter(tool => tool.projectBound).map(tool => tool.consentId);
}

/** Whether a frozen pin is a Project-bound core tool's (not a plugin's sensitive tool). */
export function projectBoundPin(actionId: string, pin: unknown): boolean {
  const tool = coreDataToolDescriptor(actionId);
  return !!tool?.projectBound && !!pin && typeof pin === 'object' && (pin as {data_class?: unknown}).data_class === tool.pin.data_class;
}
