/**
 * What a Proposal's owner chooses on its card before accepting it (ADR 0036, `chosen_on_card`): a Gmail monitor card
 * drafted where others read has its mailbox chosen among the owner's own, a schedule request its item among the person's own; every other such card (application updates,
 * alone or in a combined card) its Agent and model. Null when nothing is chosen on the card. Decision entries that show
 * no choice (lists, Today) link to the detail, which shows the matching one.
 */
export type CardChoiceKind = 'mailbox' | 'execution' | 'schedule_item'

export function cardChoiceKind(p: { chosen_on_card?: boolean | null; proposal_type: string }): CardChoiceKind | null {
  if (!p.chosen_on_card) return null
  if (p.proposal_type === 'schedule_request') return 'schedule_item'
  return p.proposal_type === 'gmail_monitor_create' ? 'mailbox' : 'execution'
}
