import { lazyPart } from '../../core/lazyPart'

export const ProjectPluginPage = lazyPart(() => import('./PluginSlot').then(module => module.ProjectPluginPage))
export const StandaloneProjects = lazyPart(() => import('./PluginStandaloneEntry').then(module => module.StandaloneProjects))
export const StandaloneWorkspace = lazyPart(() => import('./PluginStandaloneEntry').then(module => module.StandaloneWorkspace))
