import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'

// Locale JSON lives at src/locales/{lang}/{namespace}.json and is loaded
// through a minimal i18next Backend (below): each namespace of each
// language is its own dynamic-import chunk. `ns` at init is restricted to
// the first-screen namespaces, so init loads exactly those for the active
// language and for fallbackLng 'en' (i18next loads fallback namespaces
// alongside, not per missing key) — that en first-screen set is the honest
// cold cost of keeping the 34-key gap covered with zero key flash.
// 'settings'/'faultReport' are outside `ns`: they load via Backend.read
// only when a component actually declares them (useTranslation suspends
// under react.useSuspense instead of flashing raw keys).
const NAMESPACES = ['common', 'chat', 'commands', 'components', 'message', 'settings', 'faultReport'] as const
type Namespace = (typeof NAMESPACES)[number]

// Namespaces reachable on the very first paint, also the init `ns` list.
// init loads these for the active language AND for fallbackLng 'en'.
// 'settings'/'faultReport' stay out: consumed only by dialogs mounted after
// interaction, they load on first use behind Suspense, never as raw keys.
const EAGER_NAMESPACES: Namespace[] = ['common', 'chat', 'commands', 'components', 'message']

const SUPPORTED_LANGUAGES = ['en', 'zh-CN'] as const
const FALLBACK_LANGUAGE = 'en'

// Dynamic glob only: each locale file becomes its own chunk.
const localeLoaders = import.meta.glob('./locales/*/*.json') as Record<
  string,
  () => Promise<{ default: Record<string, unknown> }>
>

function supportedLanguage(value: string | undefined): string | undefined {
  if (!value) return undefined
  const exact = SUPPORTED_LANGUAGES.find((lang) => lang.toLowerCase() === value.toLowerCase())
  if (exact) return exact
  const primary = value.split('-')[0]?.toLowerCase()
  return SUPPORTED_LANGUAGES.find((lang) => lang.split('-')[0].toLowerCase() === primary)
}

function detectLanguageSync(): string {
  // Same order as the LanguageDetector config below (localStorage, then
  // navigator), resolved synchronously so init can await exactly the active
  // language's first-screen namespaces.
  try {
    const stored = supportedLanguage(window.localStorage.getItem('i18nextLng') ?? undefined)
    if (stored) return stored
  } catch {
    // localStorage may be unavailable (privacy mode); fall through.
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language : ''
  return supportedLanguage(nav) ?? FALLBACK_LANGUAGE
}

const initialLanguage = detectLanguageSync()

// Minimal i18next backend module. `read` is invoked by i18next per
// (language, namespace) it decides to load — at init for every ns in the
// `ns` option (active language + fallbackLng), and later on demand when a
// component declares a namespace outside that list or the language
// switches.
const LocaleBackend = {
  type: 'backend' as const,
  init: () => undefined,
  read: (language: string, namespace: string, callback: (err: unknown, data?: unknown) => void) => {
    const load = localeLoaders[`./locales/${language}/${namespace}.json`]
    if (!load) {
      callback(null, {})
      return
    }
    load().then(
      (mod) => callback(null, mod.default ?? mod),
      (error) => callback(error),
    )
  },
  cacheUserData: () => undefined,
}

i18n.use(LocaleBackend).use(LanguageDetector).use(initReactI18next)

// Awaited by main.tsx before bootstrap(): the init promise resolves once
// the `ns` namespaces above are loaded for lng + fallbackLng via the
// Backend. No extra options: there is no per-namespace deferral switch in
// i18next init beyond choosing the `ns` list itself.
export const i18nReady: Promise<unknown> = i18n.init({
  lng: initialLanguage,
  fallbackLng: FALLBACK_LANGUAGE,
  defaultNS: 'common',
  ns: [...EAGER_NAMESPACES],
  interpolation: {
    escapeValue: false, // React already escapes
  },
  detection: {
    order: ['localStorage', 'navigator'],
    caches: ['localStorage'],
    lookupLocalStorage: 'i18nextLng',
  },
})

export default i18n
