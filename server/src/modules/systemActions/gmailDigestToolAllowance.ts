import { GMAIL_APPLICATION_FACT_ACTION } from "@rainver/protocol";

export const GMAIL_APPLICATION_FLAG_ACTION = "source.gmail.application_updates.flag" as const;
export const GMAIL_DIGEST_READ_ACTION = "source.gmail.digest.read" as const;

/**
 * Everything an automation Run may call: its frozen mail, the Project's applications (to find the one a
 * message concerns), the dedicated fact command and the review flag. Nothing else; no general write.
 */
export const APPLICATION_UPDATE_RUN_TOOLS: readonly string[] = Object.freeze([
  GMAIL_DIGEST_READ_ACTION,
  "plugin.phd_application.application.list",
  "plugin.phd_application.application.get",
  GMAIL_APPLICATION_FACT_ACTION,
  GMAIL_APPLICATION_FLAG_ACTION,
]);
/** The tools a digest Run keeps (at creation and across a rebind): the read, plus an automation's own record tools. */
export function gmailDigestRunTools(context: { application: boolean }): readonly string[] {
  return context.application ? APPLICATION_UPDATE_RUN_TOOLS : [GMAIL_DIGEST_READ_ACTION];
}
