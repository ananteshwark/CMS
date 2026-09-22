import { useEffect, useState } from 'react'
import { api } from './api'

/** The live password policy, or null until it loads.
 *
 * Every form that sets a password needs the same two things — the rules to
 * show and the minimum to disable the button on — and each form keeping its own
 * copy of "8" is how the hard-coded minimum survived becoming configurable.
 */
export function usePasswordPolicy() {
  const [policy, setPolicy] = useState(null)
  useEffect(() => { api.get('/auth/password-policy').then(setPolicy).catch(() => {}) }, [])
  return policy
}
