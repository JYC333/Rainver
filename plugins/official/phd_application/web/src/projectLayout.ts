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
} as const;
