# Contract Management System (CMS)

A full-stack application that automates contract intake from a watched folder,
extracts contract data with the **Anthropic Claude API**, routes records through a
**human validation workflow**, detects **duplicates** (file-level and fuzzy
record-level), maintains **vendor-wise contract history**, and sends configurable
**expiry reminders** governed by department-level rules.

## Stack

| Layer      | Technology |
|------------|------------|
| Backend    | Python 3.11+, FastAPI, SQLAlchemy 2 |
| Database   | PostgreSQL (SQLite for local dev) |
| Scheduling | APScheduler (daily reminder run, Asia/Kolkata) |
| Watching   | `watchdog` (recursive folder monitoring + startup reconciliation) |
| Extraction | Pluggable AI provider — Anthropic Claude / OpenAI (ChatGPT) / Google Gemini (structured JSON outputs), pypdf / python-docx / pytesseract OCR |
| Frontend   | React 18 + Vite + React Router |
| Auth       | JWT (PBKDF2-hashed passwords), role-based: Admin / Validator / Viewer |

## Quick start

### 1. Backend

```bash
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

cp ../.env.example .env          # edit: set ANTHROPIC_API_KEY, JWT_SECRET, DATABASE_URL
python -m scripts.seed            # creates admin/validator/viewer users + demo data
uvicorn app.main:app --reload --port 8000
```

Seeded logins:

| Role      | Email                  | Password      |
|-----------|------------------------|---------------|
| Admin     | admin@example.com      | admin12345    |
| Validator | validator@example.com  | validator123  |
| Viewer    | viewer@example.com     | viewer12345   |

For OCR of scanned PDFs/images install the system packages `tesseract-ocr` and
`poppler-utils` (already included in the Docker image).

### 2. Frontend

```bash
cd frontend
npm install
npm run dev            # http://localhost:5173 (proxies /api to :8000)
```

### 3. Drop a contract in the watched folder

Copy a PDF/DOCX/JPG/PNG into `backend/watched/` (or the folder configured in
Admin Settings). The pipeline runs automatically:

```
detect file → wait for stable size → SHA-256 dedupe → queue → text extract (OCR
if scanned) → Claude structured extraction → PENDING_VALIDATION → human validates
→ duplicate detection → VALIDATED → reminder scheduler
```

### Docker

```bash
export ANTHROPIC_API_KEY=sk-ant-...
docker compose up --build     # Postgres + backend on :8000
```

## Module map

| Module | Where |
|--------|-------|
| 1 — Folder monitoring & ingestion | `backend/app/services/watcher.py` (local), `backend/app/services/gdrive.py` (Google Drive), Ingestion Log screen |
| 2 — AI extraction | `backend/app/services/extraction.py` (provider dispatcher) + `claude_extractor.py` / `openai_extractor.py` / `gemini_extractor.py`, versioned prompt in `app/prompts/` + Admin Settings |
| 3 — Human validation | `backend/app/api/contracts_api.py`, Validation Queue / Validation screens |
| 4 — Duplicate detection | `backend/app/services/duplicates.py`, Duplicate Review screen |
| 5 — Vendor history | `backend/app/api/vendors_api.py`, Vendor Master / History screens |
| 6 — Expiry reminders | `backend/app/services/reminders.py` + `scheduler.py`, Reminder Rules screen |
| 7 — Dashboard & reports | `backend/app/api/dashboard_api.py`, `reports_api.py` |

Database schema/ERD: [`docs/ERD.md`](docs/ERD.md).
Production deployment runbook (Ubuntu VM + nginx + Postgres + TLS):
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Key behaviors

- **Extraction keeps the document's shape.** A contract's commercial substance is
  in its tables — the rate card, the service levels, the payment schedule — and
  flattened to a run of words "450,000" stops being the monthly rate for L2
  support and becomes a number somewhere in the document. Tables come out as
  pipe-delimited rows in the position they occupy, and Word heading levels are
  marked (`## 1. Charges`) so a section title stays distinguishable from the
  sentence before it. Each source loses the structure differently, so each is
  handled on its own terms: **DOCX** is walked in body order (it previously read
  every paragraph and *then* appended every table, so a rate card in section 1
  came out below the signature block), **PDF** is read in pypdf's layout mode and
  the columns recovered from the resulting grid, and a **scan** is reconstructed
  from the per-word boxes OCR already records. Wrapped cells are rejoined to
  their row. Detection is deliberately conservative — numbered clause lists,
  signature blocks and page footers stay prose, because a false table invents a
  header row and claims the first line labels everything beneath it.
- **Only executed contracts enter the register.** An unsigned draft, template or
  covering note arriving in the watched folder used to become a row somebody
  validated and then rejected — and it looked exactly like a real contract until
  they opened it. Files with no evidence of a signature are archived instead,
  before the model is called, so an unsigned file costs no tokens. The check is
  the hard part: an unsigned template contains the whole signature block, so what
  counts is a *completed* block, a PDF signature object, or an e-sign artefact
  (DocuSign/Adobe envelope, "Digitally signed by", `/s/`). It leans towards
  processing when uncertain, because a false "unsigned" hides a real obligation
  while a false "signed" only leaves a draft in the queue where a person sees it.
  Archived files stay on disk and in the ingestion log, and a validator can
  **Process anyway** when the check got it wrong. Turn the gate off entirely with
  `require_signed_documents`.
- **Master agreements and what sits under them.** The register had renewal
  chains — time-successive, this year's contract replacing last year's — and
  amendments as attachments, but no way to say one contract *operates under*
  another. An SOW can now sit under its MSA, and two things follow. Terms flow
  down: an SOW rarely restates the master's payment terms or notice period, so
  those are resolved from the master **at read time and labelled as inherited**,
  rather than copied at link time — a copy goes stale the moment the master is
  amended, silently, which is the worst way for a contract term to be wrong.
  And exposure rolls up: a master's real commitment is its own value plus
  everything beneath it, which is what makes "our total exposure to this vendor"
  answerable. Currencies are reported separately and never summed, because this
  install has no FX rate and one number mixing rupees and dollars is worse than
  two honest ones. Loops and excessive nesting are refused with a reason; a
  child the reader may not open appears in neither the list nor the roll-up.
- **Contracts that arrive by email.** There were two ingestion sources — a
  watched folder and Google Drive — and executed contracts arrive as email
  attachments almost everywhere, so somebody was saving them to a folder by
  hand. That is exactly the manual step the pipeline exists to remove, and the
  point at which contracts go missing. A monitored mailbox (IMAP, so an internal
  Exchange server works) now feeds attachments into the same pipeline, recording
  **who sent it and under what subject** against each file — "where did this
  contract come from" is the first question asked about one nobody recognises.

  An email address is an open door in a way a watched folder is not: anyone who
  knows it can put a file in front of the extraction pipeline. So there is a
  sender allowlist (a full address, or a domain as `@example.com`), attachments
  are filtered by extension and size before anything is written to disk, and the
  filename — which the sender controls — is reduced to a safe basename. Each
  attachment is imported exactly once, keyed on Message-ID, with a content hash
  fallback for the scanners and fax gateways that omit it.
- **Measuring whether search actually finds the right clause — and what that
  measurement found.** There was already an eval for retrieval and it asked the
  wrong question: on eleven hand-picked pairs, does a paraphrase outscore
  unrelated text? That is separability, and a system can pass every pair while
  burying the answer at rank forty, because ranking against one distractor is
  not ranking against a corpus. So retrieval is now measured the way the
  literature measures it — **recall@k and MRR over a corpus of contract
  passages**, asked in the words a person types rather than the contract's, with
  a word-overlap baseline alongside so the numbers can be read at all.

  The first run was not flattering. On realistic questions the configured
  provider returned the right passage first **11% of the time** and missed the
  top five on 14 of 18 questions — worse than plain word overlap at recall@5.
  The separability eval had been passing throughout.

  The obvious fix was to teach the lexicon the everyday phrasings people use,
  and it looked spectacular: recall@1 went from 0.11 to 0.67 and every question
  found its answer in the top five. **It was almost entirely overfitting.** On a
  second set of questions, written afterwards and never used to change anything,
  the additions moved the numbers *not at all* — identical recall and MRR before
  and after. The lexicon helps exactly the phrasings written into it and
  generalises to none of the others, which is the honest case for carrying a
  neural encoder rather than an assertion that one would be better.

  So the admin screen shows **both** sets and says which is which, because
  showing only the tuned number is how a search engine comes to look excellent
  and feel poor. One bug surfaced while building it: an absent neural model does
  not fail, it silently falls back to the default provider — right for serving,
  wrong for measuring, because the comparison would have shown the two scoring
  identically and concluded the encoder was not worth installing when it had
  never run. Availability is now checked before a provider is measured.
- **What we actually know about a counterparty, in one place.** The pieces
  existed and never met: spend concentration was a report, uncapped liability
  was a portfolio filter, service-level breaches were a tab on one contract, an
  expired insurance certificate was a row on another screen, and the supplier's
  risk rating was a word somebody typed two years ago. "What is our exposure to
  this supplier, and what is the evidence" took five pages and a good memory —
  and it is asked at exactly two moments, before a renewal and after something
  has gone wrong, when an impression is a poor substitute for a list of facts.

  Six factors now assemble into one view: share of our spend (per currency,
  never summed), contracts carrying terms in their favour, service levels they
  missed, compliance documents expired or absent, obligations they owe us that
  are overdue, and how much is up for renewal soon. **Every point is
  attributable** — each factor carries the sentence that earned it and links to
  the contracts behind it, because a score nobody can interrogate is either
  ignored or over-trusted, and both are worse than no score.

  Three deliberate refusals. A counterparty **nobody measures scores zero
  rather than well**: absence of evidence is not evidence of good delivery, and
  rewarding it would tell people to stop measuring. **Our own** overdue
  obligations never count against them. And the **rating a person typed is never
  overwritten** — their judgement may rest on a site visit or a regulator's
  letter this system will never hold, so the two are shown side by side and a
  disagreement is surfaced rather than resolved. The report also states what it
  is not: there is no credit rating, sanctions screening or view of their
  finances here, because this installation has no network and inventing them
  from contract data would be worse than leaving them out.
- **A copy of a contract that is safe to hand over.** Contracts get shared
  outside the people who signed them — with an auditor, an insurer, a regulator,
  the other side of a dispute. What the recipient must not see is usually a
  small part of the document: the pricing, the individuals named, the account
  numbers. The options were send all of it or send none, and the first happens
  more often than anybody admits.

  The decision that shapes this is how the copy is *made*. Drawing black
  rectangles over the original PDF is the approach that has embarrassed
  governments and law firms repeatedly: the text is still in the file underneath
  and a reader can select, copy or extract it. It looks right on screen and
  leaks completely. So nothing is drawn over anything — the copy is **built from
  scratch** out of text that never contained the sensitive spans, which makes
  that failure structurally impossible rather than merely avoided. Every copy is
  checked before it is handed over: the produced PDF is read back and the
  download is refused if any redacted passage can still be found in it. The cost
  is stated plainly rather than hidden: the copy carries the words, not the
  signatures and the original layout.

  Detection proposes and **a person decides** — automatic redaction that
  silently misses a name is worse than none, because it gets trusted. Money
  amounts, email addresses, phone numbers however they are grouped, PAN/GSTIN
  and other identifiers, bank details and names after the phrases contracts use
  to introduce them are each shown in their own sentence with a tick beside
  them, and any other term can be added. The copy carries a manifest — what was
  removed, how much of each kind, by whom and why — because a document with
  unexplained gaps proves nothing, and producing one is recorded in the audit
  log: it is a contract leaving the building.
- **Service credits, and the money a portfolio quietly loses.** A contract's
  service levels were text. The register could find "99.5% uptime" in a document
  and could not answer the question that follows it: did the vendor deliver, and
  if not, what do they owe us? Nobody asked, because asking meant reading the
  clause, working the credit out by hand, and then finding the claim window had
  closed three weeks ago. That is value leakage — money the contract already
  entitles you to, lost because nothing was counting.

  A contract's commitments are now records: the metric, the target, whether it
  must be met *at least* or *at most*, the credit table, the fee a percentage is
  a percentage of, and the days the contract allows for claiming. Somebody
  records what the vendor delivered each period and the register says what it
  earned. Three details carry it. The **worst** matching tier wins, because
  credit tables are a ladder and a bad month satisfies every rung — taking the
  first match under-claims by exactly the amount worth claiming for. A
  percentage with **no fee behind it stays a percentage**, reported as such
  rather than as a number nobody can invoice. And exactly on target is a promise
  kept, not a breach — the alternative invents claims that get argued and lost.

  A breach raises an **obligation with the claim deadline on it**. That is the
  step that actually recovers the money: a report is read quarterly at best,
  while an obligation is chased by the reminder run that already exists. A
  credit whose window closes moves to lost, recorded as a state change so "we
  lost this much last year" stays the same number next quarter.

  The **Value Leakage** page reads across the portfolio for four more patterns
  already latent in the data: credits unclaimed and credits lost, auto-renewals
  that rolled because the notice window passed with no decision recorded,
  payments made against a contract that had ended and no renewal covers, and
  billing above the value the contract was signed for. As much care went into
  what it must *not* report — the contract that was properly renewed, the final
  invoice inside a 45-day trailing window, a currency that cannot be compared to
  the contract's — because a report that flags every well-managed contract is
  read once. Nothing is estimated, currencies are never summed, and each finding
  names the invoice and the date rather than offering a modelled total.
- **Accounts that close when somebody leaves.** Accounts arrived here three ways
  — an administrator typing them in, Google sign-in, OIDC auto-provision — and
  left by none. When somebody resigned their account stayed open until a person
  remembered to switch it off, and because local password login always remains
  available, disabling them in Active Directory did not close this door. On an
  air-gapped box that *is* the control: there is no cloud IdP session to revoke.

  Directory sync (LDAP/AD, over the internal network) now matches the register of
  accounts against the directory and proposes a set of changes. The dangerous
  part of that is the fix itself, so five decisions shape it. **Nothing is
  deleted, only closed** — a user is referenced by the contracts they validated
  and every audit row they wrote, and a closure is reversible. **Only governed
  accounts are deprovisioned**: an account becomes governed the first time it
  matches a directory entry, so the break-glass administrator and the service
  account are reported as unmanaged and never touched. **An empty result does
  nothing at all**, because "no users found" is a wrong base DN far more often
  than a company with no staff. **A run that would close more than a set share of
  accounts stops and asks.** And **the directory cannot grant or remove Super
  Admin**, or whoever administers the AD groups would own this application.

  The panel runs test → preview → sync in that order, and the preview is a list
  of names; the server recomputes the plan when you press Run, so the browser can
  never hand back an edited one. An account closed by a sync stops working at
  once rather than when its token expires, because every request re-checks it.
  `ldap3` is an optional dependency, imported only when this is switched on.

  Alongside it, an **access review export**: every person and every API token in
  one CSV, with the flags a reviewer actually chases — dormant for 90 days or
  never used, privileged, no second factor, governed by no directory, a token
  that can write, a token with no expiry. One table rather than three, because a
  separate export is the one that gets skimmed. The export is itself audited.
- **An API that can be written to, not only read.** Integration ran one way: an
  ERP or purchasing system could see the register but could not raise a contract
  request, attach a signed copy or close a milestone. Cloud SaaS connectors are
  rightly out of scope for an air-gapped install, which makes the open API the
  *only* integration route — and half of it was missing. Four writes now exist
  (`POST /api/v1/contract-requests`, `POST /api/v1/contracts/{sr_no}/documents`,
  `PATCH /api/v1/obligations/{id}`, `POST /api/v1/contracts/{sr_no}/notes`), and
  two things had to be right before offering them.

  *A token gains nothing retrospectively.* Each write names the scope it needs,
  an administrator ticks scopes when issuing a token (or changes them later, and
  the change is audited with what it was), and **an absent scope list reads as
  read-only**. Every token issued before scopes existed has no list recorded, and
  the other reading — "no restriction, so allow everything" — would have handed
  write access to every integration in the field on the day this shipped,
  including the reporting token somebody created two years ago and forgot.

  *A retry does not act twice.* An integration whose request times out cannot
  tell whether it arrived, so it retries; without protection that is a second
  contract request or a milestone closed twice. Writes honour an
  `Idempotency-Key` header, storing the key in the same transaction as the write
  it describes so the two cannot come apart. The same key with a *different* body
  is refused with 409 rather than replayed — that is a client bug, and replaying
  would hide it while silently dropping the second write. Keys are scoped per
  token, so two integrations both counting from 1 do not replay each other.

  Writes are attributed in the audit log to the token by name with **no user
  id**: nobody signed in, and putting a person's name against something they did
  not do is the one thing an audit trail must never do. Record-level security
  applies to writes exactly as it does to reads — a token is not a person, so it
  has the open tier only, and a write against a classified contract is refused
  with 404 rather than 403.
- **Signing a contract without leaving the building.** The air-gapped claim used
  to hold for the whole lifecycle except the one step that makes a contract
  binding: signature went to DocuSign's cloud. Selecting **Digital Signature
  Certificate** as the e-signature provider signs the PDF here, in the form the
  IT Act 2000 recognises, with no network at all. Two modes, because Indian
  practice uses both: `server` signs with the organisation's own `.pfx`
  certificate the moment a contract is sent, and `token` leaves signing to the
  person holding the USB DSC — they download the contract, sign it with their own
  DSC utility, and upload it, and the upload is refused unless it carries a valid
  signature covering the whole document (the easy mistake is uploading the
  original by accident).

  The signature is a standard `adbe.pkcs7.detached` written as a PDF incremental
  update, so the original bytes are preserved exactly and any reader — Acrobat,
  Foxit, poppler's `pdfsig` — verifies it. The certificate is checked with its
  passphrase when uploaded, and its expiry is shown in Settings, because an
  expired certificate signs without complaint and produces a signature nobody
  accepts. Two things are deliberately absent, both because they need a network:
  a trusted timestamp, and embedded revocation data for long-term validation. A
  site with an internal TSA can add the first without changing what is written.
- **Extraction covers the whole validation form**, including `savings_amount`,
  `phi_shared`, and the admin's own **custom fields** — those are defined at
  runtime, so the prompt and the structured-output schema are built per call from
  the active definitions, with a `select` constrained to its configured options.
  Returned values are coerced to each field's type and anything that will not
  coerce is dropped, because a value the form cannot render is worse than none.
- **File-level duplicates**: identical SHA-256 → logged as `DUPLICATE` with a link
  to the original ingestion record; extraction skipped.
- **Record-level duplicates** (on Save & Validate): fuzzy vendor match
  (token-set ratio ≥ 90, ignoring Pvt Ltd/LLP/Inc suffixes) + same PO number, OR
  same vendor + signing entity + overlapping dates + same service. Candidates are
  shown in a compare view and are never silently discarded — they land in the
  Duplicate Review screen where a validator confirms **Duplicate** (link+archive),
  **Renewal/Amendment** (linked into the contract thread), or **Not a duplicate**.
- **Derived dates**: if tenure is stated but end date is not, `end_date =
  start_date + tenure` (inclusive) and the field is flagged *derived* (violet
  highlight); vice versa for start dates.
- **Organization entities**: an admin-configurable list of the organization's
  own names (default: Inventurus, TruBridge, Arai, WWMG, Western Washington) is
  injected into the extraction prompt so Claude records those parties as the
  signing entity and treats the other party as the vendor. Works with any prompt
  version — if the active prompt lacks the `{organization_entities}` placeholder,
  the guidance is prepended automatically. A **deterministic post-extraction
  guard** then double-checks the result: if a known organization entity was
  still placed in the vendor field, it swaps the two parties (and their signing
  authorities), flags both fields for validator review, and records an audit
  entry — a belt-and-suspenders correction on top of the prompt.
- **Vendor merge (reversible)**: select multiple vendors in the Vendor Master
  and merge them into one survivor — contracts are re-pointed, names/aliases/
  addresses/contacts are folded in, and the absorbed vendors are archived
  (audited). Every merge is logged and can be **undone** from the "Recent
  merges" panel, which restores the source vendors, re-points their contracts
  back, and strips the aliases/addresses/contacts that were folded in.
- **Manual contract entry**: create a contract by hand (e.g. a paper contract)
  with an optional document upload; it enters the normal validation workflow.
- **Bulk import**: upload an Excel/CSV in the 15-column register format (round-
  trips with the export). Vendors and departments are matched by name (created
  if new); complete rows import as validated, incomplete rows go to the
  validation queue. Includes a dry-run preview with per-row error reporting.
- **Document attachments**: attach additional documents (amendments, annexures,
  signed copies) to a contract beyond the primary document — list, preview,
  download, soft-delete. The primary document and each attachment can be
  **previewed inline** (images and PDFs) without leaving the contract detail;
  files are fetched with the auth header and rendered from an in-memory blob,
  so nothing bypasses access control.
- **Full-text search**: the extracted/OCR'd document body is stored and
  searchable — global search returns document-text matches with a highlighted
  snippet, and the Contracts list has an "in document text" toggle.
- **Dashboard charts**: dependency-free bar charts for the 12-month expiry
  trend, contracts-by-department, and contract-value-by-department, alongside
  the existing stat tiles and expiry tables.
- **Vendor concentration / dependency risk**: the Reports screen shows how
  concentrated spend is across vendors — the Herfindahl-Hirschman Index (HHI),
  the largest vendor's share, how many vendors make up 80% of spend, and each
  vendor's share/cumulative share with a flag for any exceeding a configurable
  threshold — to surface over-reliance on a single supplier.
- **Contract value analytics**: the Reports screen shows spend analytics over
  active contracts — total value and count, value by department and by
  contract type, the value of contracts expiring per month over the next 12
  months, and the top vendors by value — all from a single
  `/reports/value-analytics` endpoint.
- **Obligations & milestones**: track deliverables/obligations within a
  contract (e.g. "Submit SLA report", "Renewal-notice deadline") as milestones
  with their own due dates and done/pending status. The contract detail lists
  and manages them (overdue items flagged), and the Dashboard surfaces the
  obligations due within 30 days or overdue across all contracts.
- **Contract notes**: validators/admins can leave collaboration notes on a
  contract (author + timestamp; author or admin can delete); viewers read-only.
- **Reminder log CSV export**: the reminder log (global on the Reminder Rules
  screen, or per-contract on the contract detail) can be exported to CSV,
  honoring the active delivery-status/contract filter, for reporting or audit.
- **Audit log CSV export**: the organization-wide audit trail can be exported
  to CSV from the Audit Log screen, honoring the entity-type/action filters
  (admin only).
- **Bulk contract-type assignment**: alongside bulk tag add/remove, the
  validation queue can set (or clear) a contract type across the selected
  contracts in one action; unchanged rows are reported as skipped.
- **Dashboard quick-links**: saved views appear as one-click links on the
  Dashboard that open the Contracts list pre-filtered (filters are also
  seeded from the URL, so a filtered view is shareable/bookmarkable).
- **Calendar (.ics) export**: export the filtered contracts' expiration dates
  as an iCalendar file (`/contracts/calendar.ics`) to import into Google
  Calendar or Outlook — each contract becomes an all-day event on its end date
  with vendor, service, department and value in the description.
- **Saved views**: on the Contracts list, save the current combination of
  filters (status, department, type, tag, search text) as a named, per-user
  preset and re-apply it in one click. Saved views are private to each user,
  re-saving a name updates it in place, and each can be deleted from the
  toolbar.
- **Contract types & tags**: each contract has a **type** (NDA, MSA, SOW,
  Lease, …) chosen from an admin-configurable vocabulary, and any number of
  free-form **tags** (labels like "urgent" or "auto-renew", optionally
  colored). Both are editable on the contract detail screen, surfaced as
  columns and filters on the Contracts list (filter by type or tag, and the
  Excel export honors the active filter), and audited on change. Tags are
  managed in Admin Settings (create/delete with in-use counts); deleting a tag
  detaches it from every contract.
- **Branding**: a deployment can carry its own name and logo instead of ours.
  Admin Settings → General takes a full name, a short name for the sidebar, and
  a logo (PNG/JPEG/WebP/GIF up to 4 MB, transparency preserved); a square
  favicon rendition is derived on upload. All three appear on the sign-in page,
  in the sidebar and in the browser tab, and are served from a **public**
  `/api/branding` — the sign-in page is read before anybody has a session.
  Until a logo is set the interface draws a neutral placeholder mark, so the
  slot is never empty and an administrator can see that a logo is something the
  system accepts. A configured name is shown **verbatim in every language**: the
  built-in name is translated, but an organisation's name is a name, not a
  translation. Emails, calendar invites, the Word add-in manifest and the
  authenticator-app issuer are deliberately **not** rebranded — the last two are
  installed on people's machines and would need a redeploy or re-enrolment.
- **Scheduled digest email**: an optional daily or weekly rollup emailed to
  admins/managers summarizing what needs attention — contracts awaiting
  validation, contracts expiring within 30 days, and documents that failed
  extraction — with deep links to each record. Frequency, day-of-week, send
  time and recipients are admin-configurable; a second APScheduler job runs it
  (rescheduled live on change), and "Send digest now" previews it on demand.
- **Extraction-failure alerts**: when a document fails extraction, admins are
  notified by email (configurable recipients, defaulting to all admins) and
  optionally via a webhook JSON POST — configured in Admin Settings.
- **Reminder snooze**: temporarily pause a contract's reminders until a chosen
  date (quick 7/30/90-day buttons or an explicit date, cleared any time) from
  the contract detail. The daily scheduler skips snoozed contracts until the
  date passes, and the schedule preview shows when reminders resume. Audited.
- **Reminder schedule preview**: each contract shows the actual upcoming dates
  its reminders will fire (computed from the resolved rule/offsets with the same
  logic the daily scheduler uses), or why they're stopped.
- **Renewal thread diff**: the contract detail shows every version in a
  contract's renewal thread side-by-side (`/contracts/{sr}/thread`), in
  chronological order, highlighting the fields that changed from the previous
  version (vendor, dates, value, service, type, PO, department…) so you can see
  how terms evolved across renewals/amendments at a glance.
- **Renewal workflow**: "Renew…" on a validated contract creates a linked draft
  pre-filled from it (vendor, service, department, value, tenure, reminder rule
  and recipients), with the new start date defaulting to the day after the old
  end date and the end date derived from the tenure. The renewal joins the same
  contract thread and enters the validation queue.
- **In-app notifications**: a notification bell in the sidebar shows each
  user's unread count and recent items; being assigned a contract creates an
  in-app notification linking straight to it. Items can be opened (marked read
  and navigated) or all marked read at once. Notifications are per-user.
- **Assignee workflow**: assign a validator or admin as the owner of a
  contract (from the validation queue's per-row picker, the contract detail,
  or a bulk "Assign to…" action). The queue can be filtered to "Assigned to
  me" or "Unassigned", assignments are audited, and only active
  validators/admins are assignable (surfaced via a validator-accessible
  assignable-users endpoint).
- **Bulk actions in the validation queue**: select many pending contracts and
  bulk-assign a department, bulk-add or bulk-remove a tag, bulk-reject, or
  bulk-validate (only rows with all mandatory fields validate; the rest are
  reported as skipped). Tag changes are per-contract audited and a no-op row
  is reported as skipped rather than updated.
- **Low-confidence highlighting**: fields below the configurable threshold
  (default 0.8) get an amber highlight on the validation screen.
- **Reminder rules**: offsets (e.g. 90/60/30/15/7/1 days before expiry),
  optional "then every N days until expiry", optional "every N days after expiry
  until acknowledged", optional escalation CC after N ignored reminders.
  Rules are mapped per department; contracts can override the rule, the offsets,
  and the recipients. Marking a contract Renewed/Terminated stops reminders.
- **Outbound event webhooks**: POST a JSON event to an external system when a
  contract is validated, rejected, renewed or terminated. The URL, an optional
  HMAC-SHA256 signing secret (delivered as an `X-CMS-Signature` header for
  receiver verification), and an optional event-subscription filter are set in
  Admin Settings, with a "send test event" button. Delivery is best-effort and
  never blocks the triggering request.
- **Notifications**: email via SMTP (set `EMAIL_DRY_RUN=false` to actually
  send), plus **Slack and Microsoft Teams** incoming-webhook channels. Add
  `slack`/`teams` to a reminder rule's delivery channels to route its reminders
  there, optionally mirror the scheduled digest to chat, and verify each
  webhook with a test button in Admin Settings. Webhook URLs are stored
  write-only. The channel layer (`app/services/notifications.py`) stays
  pluggable for further channels (WhatsApp, etc.).
- **Google Sign-In (SSO)**: users can sign in with their Google account
  alongside email/password. Admins configure the OAuth Client ID (public) in
  Admin Settings, with an optional allowed email domain and opt-in
  auto-provisioning (default role configurable). The backend verifies the
  Google ID token server-side; existing users are matched by email, and unknown
  emails are only created when auto-provision is on and a domain is set.
- **Data retention**: an admin **Data Retention** screen lists soft-deleted
  contracts, vendors and departments with counts, and lets an admin **restore**
  them (clear the soft-delete) or **permanently purge** them. Purge is a
  guarded hard delete — it cascades a contract's dependent rows (attachments,
  notes, recipients, tag links, reminder logs, duplicate candidates, and
  nulls ingestion/renewal references) and refuses to purge a vendor or
  department still referenced by a live contract. Every restore/purge is
  audited.
- **Audit**: every field change is recorded (old → new → who → when); destructive
  actions are soft-deletes only. Admins get an organization-wide **Audit Log**
  screen (filter by entity type/action, paginated) alongside the per-contract
  and per-vendor audit views.
- **User management**: admins can create users and change roles, activate/
  deactivate, reset passwords, and soft-delete accounts — with guards that
  prevent removing or demoting the last active administrator; every user can
  change their own password from the sidebar.
- **Operability**: send a **test email** from Admin Settings to verify SMTP
  (respects dry-run); **restore** a mistakenly rejected/archived contract back
  into the validation queue; Contracts, Ingestion Log and Audit screens are
  paginated to handle 10,000+ records. Health probes at `/api/health`
  (liveness) and `/api/health/ready` (readiness — DB check, 503 if down).
- **Security**: repeated failed logins for an email are throttled after a
  configurable threshold (`LOGIN_MAX_ATTEMPTS`, default 5) for a lockout window
  (`LOGIN_LOCKOUT_MINUTES`, default 15), returning HTTP 429 with Retry-After.
- **Validator workload**: the Dashboard shows a workload table grouping
  pending-validation contracts by assignee (plus the unassigned backlog), with
  a "stale" count for items waiting more than 7 days, so leads can rebalance
  work.
- **Dashboard search**: search contracts from the main page by vendor name
  (matches the vendor master and raw extracted names) and/or by expiry month.
- **Multiple watched folders**: Admin Settings accepts one folder per line;
  each is monitored recursively and changes apply live (no restart needed).
- **Google Drive monitoring**: a second ingestion source. Configure a Google
  service-account credential (read-only) and one or more Drive folder IDs in
  Admin Settings; a background poller lists those folders recursively,
  downloads new files (Google Docs are exported to PDF) into a local staging
  area, and runs them through the same pipeline — SHA-256 dedupe, extraction,
  validation and reminders all apply. Each Drive file is imported once
  (tracked by its Drive file id); the Ingestion Log shows a Source column
  (Local / Google Drive), and admins can trigger an immediate poll.

  **Setting it up** — in order, because each step depends on the one before:

  1. In the Google Cloud Console, pick (or create) a project and **enable the
     Google Drive API** for it. Without this every listing fails with a
     permission error no amount of sharing will fix.
  2. **IAM & Admin → Service Accounts → Create service account.** Then on that
     account: **Keys → Add key → Create new key → JSON**. That downloaded file
     is the credential. It is *not* the "OAuth client ID" JSON offered under
     APIs & Services → Credentials — that file has no `client_email`, cannot be
     shared with a folder, and is the usual reason Drive monitoring imports
     nothing. A service-account key has `"type": "service_account"`.
  3. Copy the account's address (`…@….iam.gserviceaccount.com`) and **share each
     Drive folder with it** as Viewer, exactly as you would with a colleague.
     Sharing the parent folder is enough; subfolders are followed.
  4. In **Admin Settings → Google & AI → Google Drive**, paste the whole key
     file, add one folder ID per line (the last segment of the folder's URL),
     set monitoring to Enabled, and save. An unusable key is rejected at this
     point with the reason.
  5. Click **Poll Drive now**. The report names what it found per folder —
     files listed, how many are importable, how many were imported — and any
     access error names the folder and the account it was refused for.

  A file is only imported if its extension is in *Supported extensions*; a
  folder of `.txt` or Google Sheets lists fine and imports nothing, which the
  poll report says in as many words. The Drive panel and the System status
  table both show the last poll's outcome, so a poller that is failing every
  cycle reads as Failing rather than Running.
- **AI extraction provider (Claude / ChatGPT / Gemini)**: choose the document-
  processing engine in Admin Settings — Anthropic Claude, OpenAI (ChatGPT), or
  Google Gemini — each with its own API key and model. A provider-agnostic
  dispatcher (`app/services/extraction.py`) assembles the prompt (including the
  organization-entity guidance and JSON-shape instruction) and delegates to the
  selected backend, which returns the same `{data, confidence}` structure so the
  rest of the pipeline is unchanged. Claude and OpenAI use native structured
  JSON outputs; Gemini uses JSON response mode. The `openai` and
  `google-generativeai` packages are optional and imported lazily — only needed
  when their provider is selected.
- **Token usage tracking**: the input/output tokens consumed by the AI provider
  when processing each file are captured from the provider response and stored
  on the ingestion record. The Ingestion Log shows per-file token counts (with
  an in/out breakdown on hover) and a running total across all processed files
  (`/ingestion/token-usage`), for cost visibility.
- **API keys**: the Claude key still falls back to `ANTHROPIC_API_KEY`
  server-side; all provider keys (Anthropic/OpenAI/Gemini) are configured in
  Admin Settings and stored write-only — the API returns a mask, never the key,
  and it is never exposed to the frontend. Models, SMTP host/port/credentials
  and dry-run mode are also admin-configurable at runtime.
- **Expiry reminders carry the contract**: the reminder email attaches the
  contract's own document file, so the recipient can read what they are being
  asked to act on without signing in. It replaces a "Contract document" link
  that pointed at `contract_link` — an absolute path on the *server's*
  filesystem, which is exactly the thing the reader cannot open; any such link
  left in an admin-customised template is now unwrapped to plain text before
  sending, since a root-relative or file path has nothing to resolve against
  once it leaves the browser. Attaching is on by default
  (`reminder_attach_document`) with a size ceiling (`reminder_attach_max_mb`,
  default 10) because relays refuse large messages; when the file is missing,
  too big, or switched off the reminder still sends and says so rather than
  promising an attachment that is not there. The reminder log records whether
  the document actually went with it.
- **Per-business-unit letterheads**: each BU is its own legal entity with its
  own stationery, so a contract prints on the paper of the business unit named
  in its BU register field. An admin uploads a full-width banner (and an
  optional footer) per BU under Admin Settings → Master data → Letterheads;
  drafts whose BU has none fall back to the default letterhead. The artwork then
  appears in the authoring editor, in the DOCX and PDF exports, in the redline
  and tracked-changes exports, in the copy shared with the vendor, and on the
  document sent for signature. Uploads are re-encoded to JPEG and their pixel
  dimensions stored, so the writers scale the banner to the page without
  decoding an image; a banner too tall to leave a usable page is refused at
  upload. The images live on disk (`LETTERHEAD_DIR`), never in the document
  JSON — an author cannot edit or delete the stationery out of a contract. In
  Word the artwork is a header part with page-anchored images, which is what
  makes it repeat on every page and reach the paper's edge.

## Rehearsing a reminder change

The one thing an administrator cannot undo here is an email. Change a reminder
rule mapped to a department with four hundred contracts and the next nightly
run tells four hundred counterparties something. Everything else — a custom
field, a template, a page permission — is on screen and reversible by changing
it back.

So the reminder rules page can rehearse. **See the next run** lists the sends
the engine would make tonight, with the addresses they would reach; inside the
rule editor, **See what this would send** answers the same question for the
rule as it stands on screen, saved or not, and says which sends would start,
which would stop, and which addresses would hear from the system for the first
time. Nothing is sent and nothing is saved, including the proposed rule.

It shares the engine rather than describing it: `reminders.due_contracts`
decides what fires, `run_daily_check` sends those, and the rehearsal displays
them. A preview that reimplemented the selection would agree with the real run
right up until somebody edited one of the two copies — and the only reason to
show a rehearsal is so it can be trusted. A test runs both and fails if they
disagree.

This is deliberately not a second copy of the database. A parallel environment
would double the storage on an air-gapped box, need its own migrations, and
still not answer the question actually being asked, which is always some form
of *what goes out tonight, and to whom*.

## Word add-in

A task pane inside Word that searches the clause library and drops approved
language into the document, and can insert a draft from the register.
[`docs/WORD_ADDIN.md`](docs/WORD_ADDIN.md) covers installing it — there is no
Office Store here, so it is sideloaded from a trusted shared folder — and is
explicit that the behaviour **inside Word is untested**, because there is no
copy of Word in the environment this was built in.

The pane cannot use the browser session: a webview does not share cookies. It
is paired instead — the CMS shows a six-character code, the pane takes it, and
gets a credential of its own that acts as that person, is listed per device
under **My account**, and stops the moment it is revoked. Nobody types a
password into a pane inside Word.

Office.js is served by the CMS rather than Microsoft's CDN, which an
air-gapped install cannot reach; `backend/scripts/fetch_office_js.py` fetches
it at build time.

## Localisation

The interface reads in English or Hindi, switched from the sidebar and from the
sign-in page — a reader who cannot read English cannot sign in to reach the
sidebar. Adding a language is a JSON file and two lines, with no code change;
[`docs/LOCALISATION.md`](docs/LOCALISATION.md) has the steps and the current
coverage, which is the application shell rather than every screen.

There is no i18n dependency. Plural forms come from `Intl.PluralRules` and
dates, numbers and currency from `Intl` too, so a locale with six plural forms
gets six, and an offline bundle carries one less vendored package.

## Accessibility

The application targets **WCAG 2.1 Level AA** and is *partially conformant*.
[`docs/ACCESSIBILITY.md`](docs/ACCESSIBILITY.md) is the conformance statement:
which criteria are met, how each is verified, and — the part worth reading —
which are not.

Enforcement is in three layers, because each catches what the others cannot.
`eslint-plugin-jsx-a11y` runs as **errors**, so a label tied to no control or a
click handler on a `<div>` fails the build. A hand-written
`className="modal-backdrop"` is a lint error too: all 30 dialogs go through
`components/Modal.jsx`, which carries Escape, the focus move, the focus trap
and the focus restore — 28 of the 29 hand-rolled dialogs it replaced had none
of them, not by decision but because each was copied from the last. And
`frontend/e2e/accessibility.spec.js` runs axe in a real browser, where contrast
ratios and duplicate ids are visible and static analysis is not.

## Tests

```bash
cd backend
python -m pytest tests/ -v
```

Covers duplicate detection (vendor normalization, both fuzzy rules, date
overlap), date derivation (parsing, tenure arithmetic), and reminder-offset
calculations (explicit offsets, periodicity, post-expiry, plus an end-to-end
run of the daily check against an in-memory DB).

Frontend: `npx eslint .` (must be clean) and `npx vitest run`. The browser
specs are dev/CI only and need a running application — see
[`frontend/e2e/README.md`](frontend/e2e/README.md).

## API

Interactive docs at `http://localhost:8000/docs` (OpenAPI). All endpoints are
under `/api` and JWT-protected; role checks: Admin (configuration), Validator
(queue + edits), Viewer (read-only).

### Integration API (`/api/v1`)

Authenticated by an API token in an `X-API-Key` header, issued under Admin
Settings → API tokens. `GET /api/v1/scopes` tells a caller what its own token
holds, so a refusal can be diagnosed without asking an administrator.

| Endpoint | Scope |
| --- | --- |
| `GET /contracts`, `/contracts/{sr_no}`, `/obligations`, `/events/catalog` | `read` |
| `POST /contract-requests` | `write:requests` |
| `POST /contracts/{sr_no}/documents` (multipart) | `write:documents` |
| `PATCH /obligations/{id}` | `write:obligations` |
| `POST /contracts/{sr_no}/notes` | `write:notes` |

Every token holds `read`; write scopes are granted explicitly and a token with
none is read-only. JSON writes accept an `Idempotency-Key` header and replay the
first response for a repeat of the same request:

```bash
curl -X POST http://localhost:8000/api/v1/contract-requests \
  -H "X-API-Key: cms_…" -H "Idempotency-Key: po-44817" \
  -H "Content-Type: application/json" \
  -d '{"title": "Radiology reporting SOW", "counterparty_name": "Acme", "priority": "high"}'
```

The document upload is deliberately not key-idempotent: a file is not a JSON
body to fingerprint, and a document that arrives twice is visible in the
attachment list and removable, unlike a state change that happened twice.
