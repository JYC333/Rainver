/**
 * Prints the access rules that the source writes as database functions (`src/composition/accessRuleFunctions.ts`), as they
 * are now: the text for a new migration after a rule changed. Reads the build in `dist/`.
 *
 *   pnpm run schema:access-rules
 */
import { ACCESS_RULE_FUNCTIONS, accessRuleFunctionSql } from "../../dist/composition/accessRuleFunctions.js";

process.stdout.write(`${ACCESS_RULE_FUNCTIONS.map(accessRuleFunctionSql).join("\n--> statement-breakpoint\n")}\n`);
