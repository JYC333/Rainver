import { readFileSync } from "node:fs";
import { join } from "node:path";

const webDir = join(import.meta.dirname, "../../../apps/web");

/**
 * The security headers production nginx adds for a static path, read from the
 * same files: `security-headers.conf` with the `map` variables of `nginx.conf`
 * resolved. Browser fixtures send them so a policy that breaks a feature fails
 * here instead of only in production. `notesNginx.browser.ts` compares this
 * reading with a real nginx.
 */
export function frontendHeaders(path: string): Record<string, string> {
  const nginxConf = readFileSync(join(webDir, "nginx.conf"), "utf8");
  const variables = new Map([...nginxConf.matchAll(/^map \$uri \$(\w+) \{\n([\s\S]*?)^\}/gm)].map(([, name, body]) => {
    const entries = [...body!.matchAll(/^\s*(default|"~[^"]+") "([^"]*)";$/gm)];
    const match = entries.find(([, key]) => key !== "default" && new RegExp(key!.slice(2, -1)).test(path));
    return [name!, (match ?? entries.find(([, key]) => key === "default"))?.[2] ?? ""];
  }));
  const headers = readFileSync(join(webDir, "security-headers.conf"), "utf8");
  return Object.fromEntries([...headers.matchAll(/^add_header (\S+) "([^"]*)" always;$/gm)].map(([, name, value]) => [
    name!.toLowerCase(),
    value!.replace(/\$(\w+)/g, (_, variable: string) => {
      const resolved = variables.get(variable);
      if (resolved === undefined) throw new Error(`security-headers.conf uses $${variable}, which nginx.conf does not map`);
      return resolved;
    }),
  ]));
}
