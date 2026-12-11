import { Navigate, useSearchParams } from 'react-router-dom'
import { GmailOAuthCallbackResultSchema } from '@rainver/protocol'

/** Retained return links from an older OAuth navigation. */
export default function GmailCallbackLanding() {
  const [params] = useSearchParams()
  const result = GmailOAuthCallbackResultSchema.safeParse(params.get('gmail'))
  return <Navigate replace to={result.success ? `/connectors?gmail=${result.data}#gmail` : '/connectors#gmail'} />
}
