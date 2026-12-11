export function gmailConnectorLink(spaceId?: string | null) {
  return spaceId ? `/connectors?gmailSpace=${encodeURIComponent(spaceId)}#gmail` : '/connectors#gmail'
}
