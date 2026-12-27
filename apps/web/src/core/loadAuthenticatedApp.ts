import { lazyPart } from './lazyPart'
import { prepareAuthenticatedTranslations } from '../i18n'

/**
 * How long the Shell waits for the first page's code. From the cache it arrives well within this. On a slow
 * network the Shell comes first, with the page's own loader, instead of being held back by the page.
 */
const FIRST_PAGE_MS = 100

/**
 * The signed-in app chunk: the Shell, every signed-in route and their strings,
 * with the code of the page the address names if it arrives soon, so the page
 * needs no fallback of its own inside the Shell.
 *
 * App's route loads it once someone is signed in. The sign-in form starts it
 * early, when the person begins to sign in, so the first signed-in screen
 * does not wait for it after the password is accepted.
 */
export const AuthenticatedApp = lazyPart(async () => {
  const [app] = await Promise.all([import('../AuthenticatedApp'), prepareAuthenticatedTranslations()])
  await Promise.race([app.firstScreen, new Promise(resolve => setTimeout(resolve, FIRST_PAGE_MS))])
  return app.default
})

let started = false

/**
 * Starts the chunk download once. Skipped while the browser reports no
 * network: a browser keeps a failed module import for the document's
 * lifetime, and the route would then show the update panel after sign-in.
 */
export function preloadAuthenticatedApp(): void {
  if (started || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
  started = true
  // A failure here is reported by the route itself if it repeats there.
  AuthenticatedApp.preload().catch(() => {})
}
