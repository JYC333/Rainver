import type { ComponentType, LazyExoticComponent } from 'react'
import type { FirstScreenModule } from './firstScreenRoutes'
import { lazyUnlessLoaded } from './lazyPart'

type PageModule = { default: ComponentType }
const evaluated = new Map<FirstScreenModule, PageModule>()

/** Records a page module that has run, so rendering it need not suspend. */
export function pageEvaluated(module: FirstScreenModule, loaded: PageModule): void {
  evaluated.set(module, loaded)
}

/** `React.lazy` for a page `loadFirstScreen` may already have loaded. */
export function lazyPage(module: FirstScreenModule, load: () => Promise<PageModule>): LazyExoticComponent<ComponentType> {
  return lazyUnlessLoaded(() => evaluated.get(module), load)
}
