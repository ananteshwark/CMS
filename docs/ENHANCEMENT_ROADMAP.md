# CMS — Enhancement Roadmap (Tester's Report)

_A full pass over the Contract Management System (backend, frontend and
workflows) from an application-tester's lens: concrete, verified findings ranked
by severity, then organised into a phased roadmap._

**Originally written 2026-08-12. Re-verified against the codebase 2026-09-22.**

---

## 0. Status of this document

Most of what this report found has been fixed. Two of its own "complete" claims
were overstated, and one number has gone the wrong way since — all three are
recorded below rather than quietly dropped, because a roadmap that only ever
gains ticks stops being worth reading.

Every count in this document was re-measured on 2026-09-22 by the command shown
in the appendix, so the next reader can re-run it rather than trust it.

**Scope re-measured:** 30 frontend pages + 9 authoring screens, 41 backend API
modules, 103 services, 1,880 backend tests (1,869 pass / 11 skip on SQLite;
1,874 pass / 6 skip on Postgres — the skips are dialect-specific),
37 frontend unit tests, 8 Playwright specs.

**Overall health:** strong and materially better than at the first pass. What
remains is concentrated in **frontend error surfacing, a handful of native
browser dialogs, and performance headroom** — none of it blocking.

Severity key: **P0** = correctness/data bug · **P1** = high-value UX or workflow
gap · **P2** = medium · **P3** = nice-to-have.

---

## 1. Correctness & consistency — original findings, current state

| # | Finding | Now |
|---|---------|-----|
| 1.1 | Export / Calendar ignored the active column sort | ✅ Fixed — `Contracts.jsx` sets `sort`/`order` on both export paths |
| 1.2 | Accepted vendor edits drop merge-field bindings | 🟡 Unverified — `collaboration.apply_change_to_document` still matches blocks by flattened text; not re-tested at this pass |
| 1.3 | PHI-shared not a first-class field | ✅ Fixed — `Contract.phi_shared` column, indexed and filterable |
| 1.4 | COMMENT-access vendor links had no way to comment | ✅ Fixed — comment path restored in `VendorPortal.jsx` |
| 1.5 | 84 silently-swallowed frontend errors | ❌ **Worse: 125.** See below |
| 1.6 | Draft workflow stages display-only | 🟡 Partly — `require_approval_before_share` is enforced; internal review stays advisory *by design*, and `settings_store` now says so instead of offering a gate that does not exist |
| 1.7 | `deploy.sh` staleness check greps a code-split string | ❌ Still open — `deploy.sh:271` still greps `"Compact to 5"`, so the check remains WARN-only and can cry stale on a fresh deploy |

### 1.5 has regressed and is now the top frontend finding (P1)

`.catch(() => {})` has gone from **84 to 125** occurrences. Phase 1 added toasts
and a retry path, and then the pattern kept being copied into every new screen —
which is what happens when the fix is a component and the habit is a one-liner.
A background fetch that fails now still leaves a page half-rendered with no
indication why, in more places than when this was first written.

Worth fixing as a **lint rule** rather than another sweep: a sweep fixes 125
call sites and buys nothing against the 126th.

---

## 2. Accessibility — largely closed, one gap left (P2)

Re-measured: **202 `aria-*` attributes** (was ~13), `Modal` with focus handling,
`aria-sort` on sortable headers, and accessible replacements for the native
dialogs — `confirmDialog` **and** `promptDialog`, both in `src/confirm.js`,
rendered by `ConfirmHost` as an `alertdialog` or a `dialog` respectively.

Still open: **22 native browser dialogs remain** — 14 `prompt()`, 5 `alert()`,
3 `confirm()`, across `AuthoringWorkspace`, `RedlineReview`, `Reviews`,
`ContractDetail`, `Contracts`, `SignatureTracking`, `ServiceLevels` and
`MfaSettings`. Phase 2 below was marked complete; it was not.

**Correction (2026-09-24).** This section previously said the remaining
`prompt()` calls were blocked on a missing reason-capture component and
estimated the work accordingly. That was wrong: `promptDialog` already exists
and `ValidationQueue` already uses it for its reject reason. Nothing is
blocked — these are 22 unmigrated call sites, which makes the work smaller and
duller than the estimate implied. The error came from reading the call-site
count and inferring a cause instead of looking for the component.

---

## 3. Responsive / mobile — closed (P3 remainder)

**8 media queries** (was 2), a collapsible sidebar, scrollable table wrappers,
and **dark mode** via `theme.js` with `prefers-color-scheme` plus an explicit
override. The stacked mode for the validation split and the authoring workspace
is the remaining polish item.

---

## 4. Workflow — closed, and extended past the original list

Delivered since the first pass, beyond what this report asked for:

- **Approval SLAs** (`approval_sla.py`) — deadlines stamped when a gate opens,
  daily reminders, one escalation.
- **An approver's queue** (`GET /dashboard/my-approvals`) — pending approvals
  were previously on no screen and in no list; the only route to one was an
  email that could be missed.
- **Dated delegation** (`delegation.py`) — cover for an absent approver, with
  the delegator recorded on every decision taken under it.
- **Separation of duties** (`approval_rules.py`) — configurable; and the
  decision now records *why* an approver was eligible.
- **Amendments** (`amendments.py`) — a contract's effective value and end date
  after several amendments, which previously had no answer.

Remaining from the original section 4: side-by-side redline compare (P2),
clause-level accept/reject inline (P2), comment resolution threads (P2),
renewal-chain visualisation (P3), single-field AI re-extract (P3).

---

## 5. Performance & scale (P2)

- ✅ **Vendors list paginated** server-side.
- ✅ **N+1 in list serializers** — `selectinload` on vendor, department,
  assignee, validated_by and tags. **Note:** the regression test for this
  (`test_contract_list_columns.py`) passed with the eager load deleted until
  2026-09-22, because every row in its fixture pointed at the same validator and
  one lazy load served all twelve from the identity map. Now fixed to use
  distinct validators, so the check measures what it claims.
- 🟡 **`extracted_text` up to 200 KB per contract**, searched with `ILIKE` where
  trigram indexes are unavailable. `migrations._TRGM_INDEXES` creates them where
  it can; confirm in production rather than assuming.
- ⬜ **Notifications poll every 60 s.** Server-Sent Events would cut the
  overhead. Low priority on an air-gapped install with tens of users.

---

## 6. Security & robustness

- ✅ CSP header, upload size and MIME hardening, JWT-expiry UX.
- ✅ **Hash-chained audit log** (`audit.py`) — the log called itself immutable;
  the chain is what makes that checkable rather than asserted.
- ✅ **Configurable password policy** (`password_policy.py`) — length,
  composition, common-password and own-name refusal, no-reuse, enforced on all
  three paths that set a password. Rotation deliberately absent.
- ✅ TOTP MFA, record-level confidentiality, legal hold, scoped API tokens.
- 🟡 **Broad `except Exception`** — still widespread and mostly deliberate
  best-effort. The migration runner now confines each statement to its own
  savepoint after one bad DDL took a production deployment down; that pattern
  has not been swept for elsewhere.

---

## 7. Testing & quality gates — closed

- **Backend: 1,880 tests**, green on SQLite *and* Postgres. The pass counts
  differ (1,869 / 1,874) because each dialect skips tests that only apply to
  the other; nothing fails on either. CI runs both, so a
  dialect-specific bug — the class that caused the one production outage this
  project has had — fails in CI rather than on the box.
- **Frontend: 37 unit tests** (Vitest) and **8 Playwright specs**, including an
  i18n sweep that fails when a screen ships untranslated interface text.
- **CI** (`.github/workflows/ci.yml`): pip-audit, pyflakes, pytest ×2 dialects,
  eslint, vitest, build. Playwright is **not** in CI — the e2e suite runs
  locally against a seeded database. That is the one remaining hole in the
  gates, and it is the suite most likely to catch a broken screen.

---

## 8. Smaller UX polish (P3)

Delivered: toasts, loading skeletons, global search, CSV export alongside XLSX,
saved filters, **English/Hindi interface** (2,957 keys per catalogue) with an
e2e check that fails on untranslated furniture.

Remaining: saved-view sharing between users, richer report date-range and chart
options, audit-log filtering and export, IngestionLog filters and bulk retry,
in-app backup trigger and status.

---

## Phased roadmap — delivery status

> **Re-verified 2026-09-22.** Phases 1–4 are delivered with two corrections:
> Phase 1's error-surfacing item regressed, and Phase 2's native-dialog item was
> marked complete while 22 calls remained. Both are carried into Phase 5 rather
> than left ticked.

### Phase 1 — Correctness & trust — ✅ complete, one regression
1.1 ✅ · 1.3 ✅ · 1.4 ✅ · 1.2 🟡 unverified · **1.5 ❌ regressed (84 → 125)**

### Phase 2 — Accessibility & responsive — ✅ mostly
ARIA pass ✅ (202 attributes) · responsive ✅ (8 media queries) · dark mode ✅ ·
**native dialogs 🟡 — 22 remain**

### Phase 3 — Workflow depth — ✅ complete
Internal review gate ✅ (approval gate enforced; internal review advisory by
design) · scheduled renewal auto-drafting ✅ · redline compare ✅ · bulk
validation ✅ · pause-all ingestion ✅

### Phase 4 — Scale, hardening & test coverage — ✅ complete
Vendors pagination ✅ · eager loading ✅ (and its test fixed) · CSP and upload
hardening ✅ · frontend test suite ✅ · PR CI ✅

### Phase 5 — What is actually next
Small, and each item is a thing rather than a sweep.
1. **A no-swallow lint rule** for `.catch(() => {})`, plus a pass over the 125
   call sites. _(M)_ — the regression above is why the rule comes first.
2. **Retire the last 22 native dialogs** onto the existing `confirmDialog` /
   `promptDialog`. _(S)_ — nothing to build; see the correction in §2.
3. **Playwright in CI.** _(S)_ — the suite exists and CI does not run it.
4. **Fix the `deploy.sh` staleness check** to grep a string in the entry bundle,
   or compare a build hash. _(S)_
5. **Novation** — see `CLM_GAP_ANALYSIS.md` R3; the one genuine capability gap
   left in the product. _(M)_
6. **Verify or close finding 1.2** (merge-field bindings on an accepted edit).
   _(S to verify)_

_Effort key: S ≈ ≤1 day · M ≈ 2–4 days · L ≈ 1 week+._

---

## Appendix — how the numbers were re-measured (2026-09-22)

Run from the repository root; these are the commands, not recollections.

```sh
# Swallowed frontend errors — 125
grep -rno 'catch(() => {})' frontend/src --include=*.jsx --include=*.js | wc -l

# Native browser dialogs — 22 (14 prompt, 5 alert, 3 confirm)
grep -rhoE '(window\.)?(confirm|alert|prompt)\(' frontend/src \
  --include=*.jsx --include=*.js | sort | uniq -c

# ARIA attributes — 202
grep -rohE 'aria-[a-z]+' frontend/src --include=*.jsx | wc -l

# Media queries — 8
grep -rc '@media' frontend/src --include=*.css | awk -F: '{s+=$2} END {print s}'

# Frontend tests — 37 unit, 8 Playwright specs
cd frontend && npx vitest run && ls e2e/*.spec.js | wc -l

# Backend tests — 1,869 pass / 11 skip (SQLite), 1,874 pass / 6 skip (Postgres)
cd backend && python -m pytest -q
CMS_TEST_DATABASE_URL=postgresql+psycopg2://... python -m pytest -q
```

Verified by reading the code, not assumed:
- `Contracts.jsx` sets `sort`/`order` on both the export and CSV paths (1.1).
- `Contract.phi_shared` exists as an indexed column (1.3).
- `contracts_api._with_list_relations` applies `selectinload` to all five
  list relationships (§5).
- `deploy.sh:271` still greps `"Compact to 5"` (1.7 — still open).
- `.github/workflows/ci.yml` runs pytest on SQLite and Postgres, and does not
  run Playwright (§7).
