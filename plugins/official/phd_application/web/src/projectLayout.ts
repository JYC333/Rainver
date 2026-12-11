export default {
  overview: 'summary',
  overviewLabel: 'plugin_phd_application.overview',
  primary: [
    { entry: 'opportunities' },
    { entry: 'board' },
    { entry: 'contacts' },
    { entry: 'materials' },
    { area: 'board', label: 'plugin_phd_application.tasks' },
    { area: 'agents' },
    { area: 'rooms' },
    { area: 'updates' },
  ],
  gmailUpdates: { entry: 'board', detailParam: 'record' },
  areas: [],
  // The same Applications views, signed in, without the Rainver Shell.
  standalone: { path: 'apply', home: 'board', title: 'plugin_phd_application.phd_project_type' },
} as const;
