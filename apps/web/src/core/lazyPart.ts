import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

type Module<Props> = { default: ComponentType<Props> }

/**
 * `React.lazy` that does not suspend for what `loaded` already has.
 *
 * An `import()` of a module that has run still answers a few ticks later: a plain lazy component shows its fallback
 * even when nothing is left to load, and React holds the next reveal for up to 300 ms. `lazy` only calls `then` of
 * what it is given and reads an answer given during that call at once, so this renders in the same pass.
 */
export function lazyUnlessLoaded<Props>(loaded: () => Module<Props> | undefined, load: () => Promise<Module<Props>>): LazyExoticComponent<ComponentType<Props>> {
  return lazy(() => {
    const module = loaded()
    return module ? { then: (resolve: (module: Module<Props>) => void) => resolve(module) } as Promise<Module<Props>> : load()
  })
}

/**
 * A part of a page whose code `preload` can fetch before the part is shown. Call it through `preloadNow` or
 * `preloadWhenIdle`, which know when not to. A `preload` that failed is not kept, so the part asks again when it is
 * first shown; what fails then is the part's failure, as with `React.lazy`.
 */
export function lazyPart<Props>(load: () => Promise<ComponentType<Props>>): LazyExoticComponent<ComponentType<Props>> & { preload: () => Promise<unknown> } {
  let ready: Module<Props> | undefined
  let loading: Promise<Module<Props>> | undefined
  const preload = () => loading ??= load().then(
    component => ready = { default: component },
    error => { loading = undefined; throw error },
  )
  return Object.assign(lazyUnlessLoaded(() => ready, preload), { preload })
}
