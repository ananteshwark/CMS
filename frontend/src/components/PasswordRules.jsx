import { useT } from '../i18n'

/** The password rules, stated before anybody types.
 *
 * Refusing a password after the fact and only then saying what was wanted is
 * the most annoying way to enforce a rule, and it teaches people to guess —
 * which is how they end up at Password1!.
 *
 * Built from the policy's structured fields rather than printed from the
 * server's own summary sentence: that sentence is English, and this is ordinary
 * interface text that has to translate like the rest of the screen.
 */
export default function PasswordRules({ policy }) {
  const t = useT()
  if (!policy) return null
  const classes = [
    policy.require_lower && t('account.pwLower'),
    policy.require_upper && t('account.pwUpper'),
    policy.require_digit && t('account.pwDigit'),
    policy.require_symbol && t('account.pwSymbol'),
  ].filter(Boolean)
  return (
    <p className="hint">
      {t('account.pwMinimum', { n: policy.min_length })}
      {classes.length > 0 && ` ${t('account.pwIncluding', { classes: classes.join(', ') })}`}
      {policy.block_common && ` ${t('account.pwNotCommon')}`}
    </p>
  )
}
