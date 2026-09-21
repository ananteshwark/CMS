// Path prefix → the name of the page. Longest match wins, so
// /contracts/import beats /contracts.
const PAGE_NAMES = [
  ['/authoring/drafts', 'Drafting queue'],
  ['/authoring/templates', 'Templates'],
  ['/authoring/clauses', 'Clause library'],
  ['/authoring/inbox', 'Redline inbox'],
  ['/authoring/signatures', 'Signatures'],
  ['/authoring/new', 'Author a contract'],
  ['/contracts/import', 'Import contracts'],
  ['/contracts/new', 'New contract'],
  ['/contracts', 'Contracts'],
  ['/validation', 'Validation queue'],
  ['/duplicates', 'Duplicate review'],
  ['/vendors', 'Vendors'],
  ['/requests', 'Contract requests'],
  ['/obligations', 'Obligations'],
  ['/repository-ai', 'Repository AI'],
  ['/report-builder', 'Report builder'],
  ['/reports', 'Reports'],
  ['/portfolio', 'Portfolio intelligence'],
  ['/leakage', 'Value leakage'],
  ['/ai-governance', 'AI governance'],
  ['/ingestion', 'Ingestion log'],
  ['/retention', 'Data retention'],
  ['/settings', 'Admin settings'],
  ['/account', 'My account'],
  ['/reviews', 'Reviews'],
  ['/rules', 'Reminder rules'],
  ['/tasks', 'My tasks'],
  ['/audit', 'Audit log'],
  ['/', 'Dashboard'],
]

export function pageName(pathname) {
  const match = PAGE_NAMES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  return match ? match[1] : 'Contract Management System'
}
