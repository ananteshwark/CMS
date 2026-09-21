import { describe, expect, it } from 'vitest'
import { pageName } from './pageNames'

/**
 * The page name is what a screen reader announces after a navigation and what
 * goes in the document title. Getting it wrong is not cosmetic: it is the only
 * confirmation a reader who cannot see the screen gets that the link they
 * followed went where they meant.
 */
describe('page names', () => {
  it('names the page a path belongs to', () => {
    expect(pageName('/contracts')).toBe('Contracts')
    expect(pageName('/settings')).toBe('Admin settings')
    expect(pageName('/')).toBe('Dashboard')
  })

  it('prefers the longest matching prefix', () => {
    // Otherwise /contracts/import announces itself as "Contracts" and the
    // reader is told they are somewhere they are not.
    expect(pageName('/contracts/import')).toBe('Import contracts')
    expect(pageName('/contracts/new')).toBe('New contract')
    expect(pageName('/authoring/clauses')).toBe('Clause library')
  })

  it('matches a child route to its section', () => {
    expect(pageName('/contracts/1234')).toBe('Contracts')
    expect(pageName('/vendors/7')).toBe('Vendors')
  })

  it('does not match a path that merely starts with the same letters', () => {
    // "/reports" must not answer for "/report-builder" — they are different
    // pages and the prefix is a substring of one another.
    expect(pageName('/report-builder')).toBe('Report builder')
    expect(pageName('/reports')).toBe('Reports')
  })

  it('falls back to the application name rather than to nothing', () => {
    expect(pageName('/somewhere-unmapped')).toBe('Contract Management System')
  })
})
