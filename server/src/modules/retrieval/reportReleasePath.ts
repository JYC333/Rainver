import { AsyncLocalStorage } from "node:async_hooks";

// Both saved and unsaved reports occupy one level. Only saved reports can
// recur by identity. Indirect reads on the same request inherit the path.
const reportPath = new AsyncLocalStorage<readonly (string | undefined)[]>();
const MAX_REPORT_CHAIN_DEPTH = 8;

export function onReportReleasePath<T>(id: string | undefined, withheld: T, check: () => Promise<T>): Promise<T> {
  const path = reportPath.getStore() ?? [];
  if (path.length >= MAX_REPORT_CHAIN_DEPTH || (id !== undefined && path.includes(id))) {
    return Promise.resolve(withheld);
  }
  return reportPath.run([...path, id], check);
}
