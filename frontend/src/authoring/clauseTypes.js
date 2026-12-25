// The clause taxonomy's default entries, keyed for translation.
//
// DEFAULT_TAXONOMY in backend/app/services/clauses.py is exactly this list, but
// the taxonomy is a setting an administrator can extend — so the server sends
// the name and this maps the ones it knows. A type somebody added themselves
// falls back to the words they typed, which is right: nobody else can know
// what "Schedule 7 Rebates" is called in another language.
const CLAUSE_TYPE_KEYS = {
  'Exit/Termination': 'clauseType.exitTermination',
  'Indemnity': 'clauseType.indemnity',
  'Limitation of Liability': 'clauseType.limitationOfLiability',
  'Confidentiality': 'clauseType.confidentiality',
  'Payment Terms': 'clauseType.paymentTerms',
  'Force Majeure': 'clauseType.forceMajeure',
  'Governing Law & Jurisdiction': 'clauseType.governingLaw',
  'Dispute Resolution/Arbitration': 'clauseType.disputeResolution',
  'IP Ownership': 'clauseType.ipOwnership',
  'Data Protection/DPA': 'clauseType.dataProtection',
  'Non-Solicitation': 'clauseType.nonSolicitation',
  'Warranty': 'clauseType.warranty',
  'Insurance': 'clauseType.insurance',
  'Audit Rights': 'clauseType.auditRights',
  'Assignment': 'clauseType.assignment',
  'Notices': 'clauseType.notices',
  'SLA/Service Levels': 'clauseType.serviceLevels',
  'Change Control': 'clauseType.changeControl',
  'Subcontracting': 'clauseType.subcontracting',
  'Anti-Bribery/Compliance': 'clauseType.antiBribery',
}

/** The reader's name for a clause type, or the administrator's own words. */
export function clauseTypeLabel(name, t) {
  return CLAUSE_TYPE_KEYS[name] ? t(CLAUSE_TYPE_KEYS[name]) : name
}
