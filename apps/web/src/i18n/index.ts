import i18n from 'i18next'
import { initReactI18next, useTranslation } from 'react-i18next'
import { en } from './en'
import { zhCN } from './zh-CN'
import { publicAuthEn } from './publicAuth.en'
import { publicAuthZhCN } from './publicAuth.zh-CN'
import { coreUiEn } from './coreUi.en'
import { coreUiZhCN } from './coreUi.zh-CN'

// The boot chunk and the worker's offline shell carry only what renders before
// sign-in: the public auth pages, the error and update panels, the language
// switch and the viewport probe. Signed-in routes load their active dictionary
// before rendering. Both dictionaries retain these same public groups.
export const BOOT_TRANSLATIONS = {
  en: { ...en, ...publicAuthEn, ...coreUiEn },
  'zh-CN': { ...zhCN, ...publicAuthZhCN, ...coreUiZhCN },
}

export type Locale = 'en' | 'zh-CN'
const LOCALE_STORAGE_KEY = 'rainver:locale'

function supportedLocale(value: string | null | undefined): Locale {
  return value === 'zh-CN' ? 'zh-CN' : 'en'
}

function storedLocale(): Locale {
  try { return supportedLocale(localStorage.getItem(LOCALE_STORAGE_KEY)) }
  catch { return 'en' }
}

const initialLocale = storedLocale()

// UI translations belong in the browser. User content and API error codes remain
// server-owned; no locale is sent as authority or persisted in the database.
void i18n.use(initReactI18next).init({
  lng: initialLocale,
  fallbackLng: 'en',
  supportedLngs: ['en', 'zh-CN'],
  resources: {
    en: { translation: BOOT_TRANSLATIONS.en },
    'zh-CN': { translation: BOOT_TRANSLATIONS['zh-CN'] },
  },
  interpolation: { escapeValue: false }, // React escapes text when it renders.
  initAsync: false,
})

function reflectLocale(locale: Locale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = locale
  try { localStorage.setItem(LOCALE_STORAGE_KEY, locale) } catch { /* private mode */ }
}

reflectLocale(initialLocale)
i18n.on('languageChanged', language => reflectLocale(supportedLocale(language)))

let authenticated = false
let selectedLocale = initialLocale
const installed = new Set<Locale>()
const reads = new Map<Locale, Promise<void>>()

export function installAuthenticatedLocale(locale: Locale, translation: object) {
  i18n.addResourceBundle(locale, 'translation', translation, false, true)
  installed.add(locale)
}

function loadLocale(locale: Locale): Promise<void> {
  if (installed.has(locale)) return Promise.resolve()
  let read = reads.get(locale)
  if (!read) {
    const dictionary = locale === 'en' ? import('./resources.en') : import('./resources.zh-CN')
    read = dictionary.then(({ default: resource }) => installAuthenticatedLocale(locale, resource))
      .finally(() => reads.delete(locale))
    reads.set(locale, read)
  }
  return read
}

export async function prepareAuthenticatedTranslations() {
  authenticated = true
  do { await loadLocale(selectedLocale) } while (!installed.has(selectedLocale))
}

export function setLocale(locale: Locale): void {
  selectedLocale = locale
  if (!authenticated || installed.has(locale)) { void i18n.changeLanguage(locale); return }
  void loadLocale(locale).then(() => {
    if (selectedLocale === locale) void i18n.changeLanguage(locale)
  }).catch(() => { /* Keep the current language available if the new dictionary is offline. */ })
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === LOCALE_STORAGE_KEY) setLocale(supportedLocale(event.newValue))
  })
}

export function useAppTranslation() {
  const { t, i18n: instance } = useTranslation()
  return { t, locale: supportedLocale(instance.resolvedLanguage), setLocale }
}

export default i18n
