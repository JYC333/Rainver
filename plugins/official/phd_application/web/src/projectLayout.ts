export default {
  icon: 'graduation-cap',
  overview: 'summary',
  overviewLabel: 'plugin_phd_application.overview',
  primaryLabel: 'plugin_phd_application.manage',
  primary: [
    { entry: 'board', icon: 'table' },
    { entry: 'opportunities', icon: 'telescope' },
    { entry: 'contacts', icon: 'users' },
    { entry: 'materials', icon: 'folder' },
  ],
  gmailUpdates: { entry: 'board', detailParam: 'record' },
  areas: [
    { area: 'board', label: 'plugin_phd_application.tasks' },
    { area: 'notes' },
    { area: 'files' },
    { area: 'agents' },
    { area: 'rooms' },
    { area: 'updates' },
  ],
  // The same Applications views, signed in, without the Rainver Shell.
  standalone: { path: 'apply', home: 'summary', title: 'plugin_phd_application.phd_project_type' },
} as const;
