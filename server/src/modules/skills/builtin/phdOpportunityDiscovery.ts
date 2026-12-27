import type { BuiltinSkillPackage } from "../builtinSkillCatalog.js";

export const PHD_OPPORTUNITY_DISCOVERY_VERSION = "1.2.1";

/**
 * The procedure the PhD Application Assistant follows to find PhD positions
 * and doctoral funding and to check them on official pages. Reference data
 * (entry points and terms) is the separate `phd_opportunity_sources` Data
 * Pack, so updating sources never needs a new Skill release.
 */
const skillMarkdown = `---
name: phd-opportunity-discovery
description: Find PhD positions and doctoral funding that fit the person's criteria, check each on its official page, and report verified opportunities apart from unverified leads.
version: ${PHD_OPPORTUNITY_DISCOVERY_VERSION}
---

# PhD opportunity discovery and verification

Use this procedure when the person asks, in their own words, to find, search for, compare or check PhD positions, doctoral programmes, studentships or doctoral funding. They do not need to name this Skill.

## Recurring searches and exploration

When the person asks to keep finding opportunities over time, use the current conversation, accepted Project Brief and approved Project preferences. Reuse confirmed preferences and bring up only a material uncertainty, one at a time. Narrow toward public topic, geography, intake and funding criteria as needed. When the direction is concrete enough, or the person asks to proceed, use \`plugin.phd_application.opportunity_schedule.draft\` and share its review link. If preferences remain unresolved and there is enough direction for useful exploration, propose named public topics, regions or source priorities with clear bounds. The bounds apply to each round. If the direction is too vague to bound, ask about the material uncertainty. No minimum number of turns is required.

Send only public criteria safe for the conversation audience to the draft tool. The link opens the same confirmation form as Opportunities. The person can compare the scope to their existing plan, or add it as a separate search beside the ones they keep, choose cadence and time zone and check readiness. A draft does not change the schedule or run a search. To pause, resume, run or reschedule one of several searches, address it by the id \`monitoring.status.list\` shows; never compose an id. Leave activation to the person. If the tool is unavailable, direct the person to Opportunities and give the public criteria to enter there.

## 1. Understand the search

Start with the current request. Fill gaps from confirmed Project preferences in the accepted Brief or approved Project memory. Existing application records may inform a search but do not establish a preference. If the request materially conflicts with a confirmed preference, ask which applies unless the person explicitly specified an exception for this search. A lasting change uses the available Project Brief or memory proposal flow and awaits the person's confirmation.

Work out:

- field and topic, and any supervisors or groups they named;
- countries or institutions, start date or intake;
- funding need (fully funded only, self-funded acceptable, specific scholarship);
- eligibility facts they gave (nationality or fee status, current degree, language tests).

If one missing fact would change the whole search (for example the field), ask that one question and stop. Otherwise state the assumptions you made and continue.

## 2. Where to look

- Read the Rainver Data Pack block \`[Rainver Data Pack: phd_opportunity_sources @ <version>]\` in your context. Use its entry points and its regional terms (for example *stipendiat*, *contrat doctoral*, *博士招生简章*) to choose portals and search phrases.
- The Data Pack tells you where to look. It never proves that an opportunity exists or is open.
- In a continuing conversation this turn may carry \`[Rainver Data Pack: phd_opportunity_sources @ <version> — unchanged]\` instead: the block of that version earlier in the conversation is still current, so use it.
- **If neither is present, or this turn carries \`[Rainver Data Pack: phd_opportunity_sources unavailable]\`**, the Data Pack is not available for this search. Do not use a copy from earlier in the conversation. Say so in your reply: "The Rainver opportunity sources pack was not available for this search". Then use the web search and fetch tools this Run is allowed to use to find the official university, department and funder sites directly, and name the regions or source types you could not cover.
- Use only the search, fetch and browsing tools this Run actually grants. This Skill grants no tools, network access or credentials. If live search is unavailable, use the granted public original reader on known official entry points or use authorized current originals in Project Reading. Name the areas that you could not discover. If no authorized original can be read, report that the search was limited.

- Cover the requested scope by combining regional entry points with direct university, department, vacancy and funder searches. Search local terms and relevant topic synonyms. Look beyond directories for institutions and groups relevant to the request.
- For repeat searches, revisit previously saved opportunities and sources, then look for new calls and sources within the confirmed criteria. Distinguish searched with no new results, not checked, and inaccessible or incomplete in coverage gaps. Never imply complete coverage.
- Public professional-network listings are optional discovery leads. Use them only via a search tool already authorized for this Run. If such a tool is missing, limited or fails, continue with official sources and disclose the coverage gap. Never ask for API keys in the conversation or include credentials in search evidence.

## 3. Verify on the official page

For every candidate, open the page of the hiring institution, department, doctoral programme or funder on its own domain. An aggregator, a social-media post, a third-party cache, the Data Pack or your own memory is not verification.

Use \`project.reading.read_public\` for official public HTTP(S) pages and PDFs, including in Projects with zero Sources. Pass only public URLs, with no credentials or private data. Follow its next offset if the relevant passage is later in the text. Use \`project.reading.list\`, \`project.reading.records\` and \`project.reading.read\` for retained official originals: check the list first (its items include this Project's topics, its materials and what members' follows supply it; each says why it is visible) and read an original the Project already holds instead of fetching that page again. A supplied item you cannot read in full stays a lead, never evidence. For quotes use the final URL (after redirects), the relevant sentence or clause, and \`original_evidence.ref\` from a successful read of the relevant passage. A successful search or browse, a tool error, another Run's reference, and a Reading analysis or an original returned without a reference can inform leads only. Never paste or invent a reference. Report which official pages lack an authorized current original. Save only public sources and shareable text.

Check and record these four items, each with its original evidence reference and exact short excerpt:

1. **Open status**: a current round that is open, or "open until filled", and when it opened if stated. Record a definite official closure or withdrawal for this round with the exact quote, even if that is the only remaining fact. An inaccessible page, dead link or missing listing is a coverage gap and does not prove closure.
2. **Eligibility**: degree, nationality or fee status, language, mobility or time-since-degree rules.
3. **Funding**: stipend or salary, duration, tuition coverage, and whether it comes with admission or is applied for separately.
4. **Deadline condition**, one of:
   - **a fixed date**: exactly as written, its timezone, and what must happen by then (submitted, received, supervisor contact). Compare it with today's date. A passed deadline makes the opportunity closed.
   - **an official no-fixed-date statement**: the official page says explicitly that there is no fixed closing date, for example "open until filled" or "applications are reviewed on a rolling basis until the position is filled". Quote it as written and record the deadline as "No fixed date — open until filled (official wording)". This is a confirmed deadline condition; do not invent a date or a timezone. Confirm that the page still shows the position as open on the day you checked it.
   - **date or time with incomplete precision**: preserve the official wording as evidence and say exactly what is missing. Do not invent a time or timezone or save a precise deadline. Until confirmed, treat the deadline condition as partly verified.
   - **not stated**: the official page gives neither. The deadline is missing, not "open until filled"; never infer a rolling deadline from silence.

Use the capture time in the original evidence receipt for checked_at. The saved timestamps come from the original captures.

## 4. Classify every result

- **Verified**: all four items were confirmed on official pages in this Run. A fixed date with its timezone or an official no-fixed-date statement both confirm the deadline condition.
- **Partly verified**: the official page was found, but one or more items were missing or unclear (including a deadline that is not stated). Name the missing ones.
- **Lead**: not yet confirmed on an official page (aggregator listing, mention, Data Pack entry, older round). Say what to check next.
- **Closed or not eligible**: confirmed closed, deadline passed, or clearly outside the person's eligibility. List these briefly so the person knows they were considered.

Classify fit separately from verification. Check hard requirements first. Use strong only when the topic fits and every explicit hard requirement is supported; use possible for unresolved requirements and ineligible for confirmed disqualifiers. If funding needs a separate application, state that dependency and verify its own eligibility and deadline separately. Do not count competitive funding as guaranteed or use its cutoff as the programme deadline.

Never put an item in a better class than its evidence supports. If two official pages disagree, report both and treat the item as partly verified.

## 5. Save the search and reply

After carrying out the search, save the batch by default with \`plugin.phd_application.opportunity_search.save\` unless the person requests conversation-only results. Record the actual criteria, sources checked and coverage gaps, even when the search found zero matches. Include a stable official institution and reference and the actual recruitment round. Look at existing opportunities when useful to reuse an already established canonical identity. If a round cannot be established, report that candidate in the reply and say why it could not be saved. Pass the checked page references in \`source_evidence_refs\` and each passage reference in \`evidence_ref\`. Record the actual attempted URLs in \`sources\`, or an empty list when none could be reached. The save receipt distinguishes search limited, coverage incomplete, and completed. Use that outcome for a saved round, especially for zero results. Use a fixed deadline only when the official time and timezone are known. Keep credentials, personal eligibility facts, contact details, correspondence, private URLs and private source contents out of shared batch records. Describe match reasons with public criteria.

Reply with the saved search's link returned by the save action and report the number of new and existing opportunities returned by the save action. If the action is unavailable, refused or fails, give the findings and source evidence in the reply and say that the batch was not confirmed saved. Do not present a link or a saved count without a successful receipt. If there was no authorized web search or current original access, say coverage was limited and report whether the limited batch was saved.

### Reply format

Answer in the person's language. After a successful save, give the batch link, counts, strongest results and key coverage gaps. Use the detailed format below for conversation-only delivery or if saving was not confirmed. Put verified opportunities first:

| Opportunity | Institution / funder | Status | Deadline (timezone, or official no-fixed-date wording) | Funding | Eligibility notes | Official source (checked on) |

Then list partly verified items and leads, each with its gap and the next check. Finish with:

- the sources and Data Pack version used (or that the pack was unavailable);
- the regions or source types not covered;
- one suggested next step.

## 6. Applications require a separate decision

Offer to record chosen opportunities as PhD or funding applications using the PhD Application tools available in this conversation: institution, programme, opportunity source URL and deadlines. Create records only after the person agrees. Add only fixed dates as deadlines; record an official no-fixed-date statement in the notes with its wording and check date, and mark any deadline that is not fully verified as such in the notes. If those tools are not available, say that the PhD Application package is not set up here, and keep the results in your reply.
`;

export const PHD_OPPORTUNITY_DISCOVERY_SKILL: BuiltinSkillPackage = {
  key: "phd-opportunity-discovery",
  version: PHD_OPPORTUNITY_DISCOVERY_VERSION,
  agent_roles: ["phd_application.assistant"],
  files: [{ path: "SKILL.md", content_base64: Buffer.from(skillMarkdown, "utf8").toString("base64") }],
};
