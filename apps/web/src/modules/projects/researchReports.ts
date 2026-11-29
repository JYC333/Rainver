import type { ProjectResearchReport } from '../../types/api'

export function latestReadableResearchReport(reports: ProjectResearchReport[]): ProjectResearchReport | null {
  let latest: ProjectResearchReport | null = null
  let latestReadable: ProjectResearchReport | null = null
  for (const report of reports) {
    if (!latest || report.created_at.localeCompare(latest.created_at) > 0) latest = report
    if (report.status !== 'rejected'
      && (!latestReadable || report.created_at.localeCompare(latestReadable.created_at) > 0)) latestReadable = report
  }
  return latestReadable ?? latest
}
