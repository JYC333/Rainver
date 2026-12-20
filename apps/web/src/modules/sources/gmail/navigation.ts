/** The owner's application updates that need attention, on the Gmail page with the rules of one Space. */
export const GMAIL_APPLICATION_RULES_ANCHOR = 'gmail-application-rules'

export function gmailApplicationRulesLink(spaceId: string) {
  return `/connectors?gmailSpace=${encodeURIComponent(spaceId)}#${GMAIL_APPLICATION_RULES_ANCHOR}`
}

export function gmailConnectorLink(spaceId?: string | null) {
  return spaceId ? `/connectors?gmailSpace=${encodeURIComponent(spaceId)}#gmail` : '/connectors#gmail'
}
