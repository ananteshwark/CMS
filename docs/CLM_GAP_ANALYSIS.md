# CLM Gap Analysis & Roadmap — vs. the Top 5 Global Contract Management Tools

**Author:** Application tester / product review
**Date:** 2026-08-14
**System under test:** IKS Contract Management System (air-gapped, FastAPI + React, offline deploy)

---

## 1. Method & scope

**Benchmark set — the five most widely deployed enterprise CLM platforms** (Gartner
Magic Quadrant for CLM, Forrester Wave, and G2/Capterra install base, 2024–2025):

| # | Tool | Known for |
|---|------|-----------|
| 1 | **Icertis** | Enterprise CLM leader; obligation & compliance management, AI (Copilot) |
| 2 | **DocuSign CLM + IAM** | Largest e-signature base; workflow, CLM, AI "Navigator" repository |
| 3 | **SAP Ariba / SAP CLM** | Procurement contracts, spend & sourcing integration |
| 4 | **Conga CLM (ex-Apttus)** | Salesforce-native, clause/template governance, X-Author for Word |
| 5 | **Ironclad** | Modern digital contracting, no-code Workflow Designer, AI redlining |

_Adjacent AI-first tools referenced where relevant: Evisort (now Workday), LinkSquares, SirionLabs, Agiloft, ContractPodAi._

**How compared:** capability-by-capability across the full contract lifecycle
(intake → authoring → negotiation → approval → signature → repository →
obligations → renewal → analytics), plus platform concerns (AI, integrations,
security, admin). Each capability is rated for **our system**: ✅ Have ·
🟡 Partial · ❌ Gap.

**Deployment caveat (important):** this system is **air-gapped / offline by
design**. Several "gaps" in cloud CLM tools (Salesforce/ERP connectors, cloud
SSO/IdP, hosted AI) are **partially or wholly out of scope** for this
deployment model — they are flagged **[cloud-dependent]** and de-prioritized.
The roadmap focuses on capabilities that deliver value **within** an air-gapped
enterprise install.

---

## 1a. Status of this document

**Originally written 2026-08-14. Re-verified against the codebase 2026-09-22.**

> This is **round 1**, benchmarked against the incumbent CLM suites.
> `CLM_AI_GAP_ANALYSIS.md` is round 2 and asks the harder question — how this
> compares with the tools whose entire pitch is AI. Read that one for the AI
> picture; it has its own date and has **not** been re-verified here.

The original review named seventeen gaps, G1–G17. **Fourteen are closed, two
are partial, and one is out of scope by design** — so a document still listing
them as missing was describing an earlier plan rather than the system. One gap
the original review did not name has become visible since (novation, R3 below),
which is the ordinary way of things: closing fourteen gaps moves the edge of
what the product cannot do rather than removing it.

Sections 2 onward have been rewritten from the code. The G-numbers are retired;
what remains is renumbered R1–R3, because a list where most entries say "closed"
is a changelog pretending to be a plan.

**How the re-verification was done, and what it is worth.** Each capability was
checked for a named module, endpoint and screen, and the module's own
documentation was read. That is enough to say a capability *exists and is
reachable*; it is not a depth review, and it does not measure how a capability
compares with a competitor's mature version of the same thing. Where something
is genuinely partial it is marked 🟡 with the specific limit named, rather than
rounded up. The file and function references below are the evidence: they are
how a later reader checks this document instead of trusting it.

---

## 2. Current state

The core loop — intake → author → negotiate → approve → sign → track → renew —
is complete, and so is most of what the original review called enterprise-tier.

- **Intake** — a request form any signed-in user can submit, a triage queue, and
  conversion into a drafting template (`requests_api.py`, `intake_copilot.py`,
  `ContractRequests.jsx`).
- **Authoring & negotiation** — template and clause library with playbook tiers,
  a rich editor, version history and compare, a tokenised vendor portal with
  suggesting mode → tracked changes → accept/reject, an internal review
  workflow, and a Word task pane with its own paired credential
  (`word_addin.py`, `addin_api.py`).
- **Approvals** — conditional, ordered, banded stages configured from the admin
  screen, with SLA deadlines that are stamped when a gate opens, chased daily
  and escalated once (`approval_sla.py`); dated delegation for cover
  (`delegation.py`); and configurable separation of duties recording why each
  approver was eligible (`approval_rules.py`).
- **Signature** — provider-agnostic envelopes, DocuSign, webhooks, completion
  certificate, signing order, and an offline DSC path for the form the IT Act
  2000 recognises.
- **Post-signature** — obligations extracted into a trackable register,
  service levels, payment schedules, value-leakage analysis, and amendments
  that change what the register says the contract is worth
  (`amendments.py`, `obligations.py`, `payments_api.py`, `leakage.py`).
- **Repository AI, offline** — per-contract abstract and key terms, a local
  embeddings index, hybrid keyword+vector search, and Q&A with citations
  (`repository_ai_api.py`, `embeddings.py`, `citations.py`).
- **Platform** — OIDC against an internal IdP with local fallback, TOTP MFA,
  LDAP directory sync and deprovisioning, record-level confidentiality, legal
  hold, a hash-chained audit log, scoped API tokens, outbound event webhooks,
  configurable password policy, and an English/Hindi interface (2,957 keys per
  catalogue).

---

## 3. Capability comparison matrix

Legend: ✅ Have · 🟡 Partial · ❌ Gap · _[cloud]_ = cloud-dependent, out of scope air-gapped

Ratings for **us** re-verified 2026-09-22; the evidence column says where.

| Capability area | Us | Evidence | Icertis | DocuSign CLM | SAP Ariba | Conga | Ironclad |
|---|:--:|---|:--:|:--:|:--:|:--:|:--:|
| Intake / contract request forms | ✅ | `requests_api.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| No-code workflow / approval designer | 🟡 | stage table, not a canvas | ✅ | ✅ | ✅ | ✅ | ✅ |
| Conditional / parallel / delegated approvals | ✅ | `esign_api.required_stages`, `delegation.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Approval SLA, reminders, escalation | ✅ | `approval_sla.py` | ✅ | ✅ | ✅ | 🟡 | ✅ |
| Separation of duties on approvals | ✅ | `approval_rules.py` | ✅ | 🟡 | ✅ | 🟡 | 🟡 |
| Clause playbooks / fallback language | ✅ | `playbook.py`, `playbook_tier` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Deviation / risk scoring vs standard | ✅ | `playbook.py`, `contract_risk.py` | ✅ | ✅ | 🟡 | ✅ | ✅ |
| Third-party paper: AI import + clause mapping | ✅ | `contract_import.py`, `autoredline.py` | ✅ | ✅ | 🟡 | ✅ | ✅ |
| Obligation extraction & tracking | ✅ | `obligations.py`, `service_levels.py` | ✅ | ✅ | ✅ | 🟡 | ✅ |
| MS Word add-in / .docx round-trip redlining | ✅ | `word_addin.py`, `IMPORT_TRACKED` | ✅ | ✅ | 🟡 | ✅ | ✅ |
| Repository-wide AI search / "chat with contracts" | ✅ | `repository_ai_api.py` | ✅ | ✅ | 🟡 | 🟡 | ✅ |
| AI summarization / auto-abstract | ✅ | `Contract.ai_summary`, `ai_key_terms` | ✅ | ✅ | 🟡 | 🟡 | ✅ |
| Custom fields / configurable schema per type | ✅ | `custom_fields_api.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Custom report builder + scheduled reports | ✅ | `report_builder_api.py`, `report_delivery.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Cycle-time / bottleneck analytics | ✅ | `GET /reports/cycle-time` | ✅ | ✅ | ✅ | 🟡 | ✅ |
| **Contract amendments → effective terms** | ✅ | `amendments.py` | ✅ | 🟡 | ✅ | ✅ | 🟡 |
| Payment schedules / milestone billing | ✅ | `payments_api.py` | ✅ | 🟡 | ✅ | ✅ | 🟡 |
| Spend under management / savings tracking | ✅ | `payments_api.py`, `leakage.py` | ✅ | 🟡 | ✅ | ✅ | 🟡 |
| Tasks / @mentions / assignments | ✅ | `tasks_api.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| SSO (SAML/OIDC) + SCIM provisioning | 🟡 | OIDC + LDAP sync; no SAML, no SCIM | ✅ | ✅ | ✅ | ✅ | ✅ |
| Configurable password policy | ✅ | `password_policy.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Field-level permissions / legal hold | ✅ | `record_access.py`, `Contract.legal_hold` | ✅ | ✅ | ✅ | ✅ | 🟡 |
| CRM / ERP / procurement integration _[cloud]_ | ❌ | de-scoped; `event_webhooks.py` instead | ✅ | ✅ | ✅ | ✅ | ✅ |
| Multi-language UI / multi-currency FX | ✅ | `i18n/` (en, hi), `fx.py` | ✅ | ✅ | ✅ | ✅ | 🟡 |
| Supplier onboarding / counterparty risk profile | ✅ | `counterparty_risk.py`, `compliance_api.py` | ✅ | 🟡 | ✅ | 🟡 | 🟡 |
| E-signature (core) | ✅ | `esign_api.py`, `pdf_sign.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Clause library + templates | ✅ | `clauses_api.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Version history + compare | ✅ | `authoring_api.py` | ✅ | ✅ | ✅ | ✅ | ✅ |
| Renewal automation + reminders | ✅ | `contract_actions.py`, `rules_api.py` | ✅ | ✅ | ✅ | 🟡 | ✅ |
| Audit trail | ✅ | `audit.py` (hash-chained) | ✅ | ✅ | ✅ | ✅ | ✅ |

---

## 4. What is actually left

Three things, and only one of them is a gap anybody should plan around.

### R1 — No visual workflow designer 🟡
Approval stages are configured in a **table**: name, approver role, order,
condition (`always` / `value_gte` / `contract_type` / `department`) and SLA
days, edited in Admin Settings and stored as the `approval_policy` JSON. Stages
sharing an order number run in parallel; later bands wait for earlier ones.

What the leaders have and this does not is a **canvas** — drag-drop branching,
loops, sub-workflows, and a preview of the path a given contract would take.

**Honest assessment: low priority.** The table expresses every rule the domain
has so far needed, and a canvas is mostly a selling surface for the
configuration underneath it. The part genuinely worth building is not the
canvas but **a dry run**: "given this draft, which stages apply, in what order,
and who can decide each" — answerable today from `required_stages` and
`_approvals_state`, and currently shown only once a draft already exists.
**Effort: S** for the dry run, **XL** for a designer.

### R2 — SAML and SCIM 🟡
OIDC authorization-code login against an internal IdP works
(`services/oidc.py`), with local password login always available as a fallback,
and LDAP directory sync handles provisioning and deprovisioning
(`services/directory.py`).

Missing: **SAML 2.0**, which some older internal IdPs — ADFS in particular —
still prefer, and **SCIM**, which is a cloud provisioning protocol and largely
moot behind an air gap given the LDAP sync. **Effort: M** for SAML. SCIM stays
de-scoped unless the deployment model changes.

### R3 — Novation ❌
Changing *who a contract is with* has no path. Amendments deliberately refuse
it (`services/amendments.py`, `AMENDABLE_FIELDS`): a change of counterparty is
a novation, usually a three-way agreement, and letting an amendment rewrite the
vendor on a signed contract would silently break every history, spend and
concentration figure attached to it.

Today the only way to record one is a new contract linked into the same thread,
which loses the continuity that a novation is precisely about preserving.
**This is the one genuine capability gap in the list.** **Effort: M** — a
novation record linking outgoing and incoming counterparty with an effective
date, with the vendor-facing reports taught to follow it.

### De-scoped by design
Cloud CRM/ERP/procurement SaaS connectors, hosted-AI dependencies, cloud
SSO/SCIM to public IdPs, vendor-hosted analytics. What stands in their place is
a documented, scope-limited REST API (`api_tokens_api.py`, `api_scopes.py`) and
outbound event webhooks (`event_webhooks.py`) that an internal integration can
drive. Revisit only if the deployment model changes.

---

## 5. Caveats

- Competitor capabilities are assessed at the **category level** from public
  product documentation and analyst reports (2024–2025); exact feature depth
  varies by edition and evolves quickly, especially in AI. They have **not**
  been re-verified since the original review and should be treated as older
  than the ratings for this system.
- Ratings for **our system** reflect the codebase as of **2026-09-22**, verified
  as described in §1a: a capability is rated on whether it exists and is
  reachable, not on how it compares in depth with a mature competitor
  implementation.
- Effort estimates are engineering-only and assume the existing stack; they
  exclude change management, data migration and security review.
- A document like this goes stale silently. The evidence column exists so the
  next reader can check a row in about a minute rather than believing it.
