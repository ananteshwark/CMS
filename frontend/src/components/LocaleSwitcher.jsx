import { LOCALES, useI18n } from '../i18n'

/**
 * Picks the interface language.
 *
 * It sits in the sidebar next to the theme toggle rather than behind a
 * settings page, because somebody who cannot read the interface cannot find a
 * settings page in it. Each language is named in its own script for the same
 * reason: a reader looking for Hindi is looking for "हिन्दी", not for the
 * English word "Hindi".
 *
 * The choice is stored per browser, not per account. It has to work on the
 * sign-in page, which is exactly where nobody has an account yet.
 */
export default function LocaleSwitcher({ id = 'locale-switcher' }) {
  const { locale, setLocale, t } = useI18n()
  if (LOCALES.length < 2) return null
  return (
    <div style={{ marginTop: 6 }}>
      <label htmlFor={id} className="sr-only">{t('locale.label')}</label>
      <select id={id} value={locale} onChange={(e) => setLocale(e.target.value)}
        style={{ width: '100%' }}>
        {LOCALES.map((l) => (
          // `lang` so a screen reader pronounces each name in its own
          // language rather than reading Devanagari as if it were English.
          <option key={l.code} value={l.code} lang={l.code}>{l.name}</option>
        ))}
      </select>
    </div>
  )
}
