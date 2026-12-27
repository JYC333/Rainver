import { createHash } from "node:crypto";
import pg from "pg";

/**
 * Lets PostgreSQL keep the plan of a statement for the life of its connection.
 *
 * Tests run the same long access queries hundreds of times on nearly empty
 * tables, where planning costs many times what execution does. A named
 * statement is parsed once per connection. PostgreSQL would still plan its first
 * five runs, and go on when a plan for the values at hand looks cheaper, so
 * `force_generic_plan` has each planned once, in the access rule functions too.
 * Results are the same. Production sends unnamed
 * statements, so the load test, which measures it, runs without this.
 *
 * Only statements with parameters are named: without them the text usually
 * holds a value of its own and would not come again. A test that changes the
 * schema gives every statement a new name, because PostgreSQL refuses a kept
 * plan whose result columns changed.
 */
const installed = Symbol.for("rainver.test.planReuse");
type Query = (this: pg.Client, ...args: unknown[]) => unknown;
const client = pg.Client.prototype as unknown as { query: Query; connect: Query; [installed]?: true };

if (!client[installed]) {
  client[installed] = true;
  const connect = client.connect;
  client.connect = function connectWithOnePlan(...args) {
    const { connectionParameters } = this as unknown as { connectionParameters: { options?: string } };
    connectionParameters.options = [connectionParameters.options, "-c plan_cache_mode=force_generic_plan"].filter(Boolean).join(" ");
    return connect.apply(this, args);
  };
  const query = client.query;
  client.query = function namedQuery(...args) {
    const [first, values] = args;
    const config = (typeof first === "string" ? { text: first } : first) as
      { text?: unknown; values?: unknown[]; name?: string; submit?: unknown } | undefined;
    if (typeof config?.text === "string" && SCHEMA_CHANGE.test(config.text)) schemaChanges++;
    const parameters = Array.isArray(values) ? values : config?.values;
    if (typeof config?.text !== "string" || config.submit || config.name || !parameters?.length || !REPEATABLE.test(config.text)) {
      return query.apply(this, args);
    }
    return query.call(this, { ...config, name: statementName(config.text) }, ...args.slice(1));
  };
}

let schemaChanges = 0;
const SCHEMA_CHANGE = /\b(?:ALTER|CREATE|DROP)\b/i;
const REPEATABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;

function statementName(text: string): string {
  return `t${schemaChanges}_${createHash("sha1").update(text).digest("hex")}`;
}
