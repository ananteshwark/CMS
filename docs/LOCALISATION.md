# Localisation

The interface can be read in more than one language. English is the source;
Hindi is the second catalogue, which exists to prove the machinery end to end
rather than to be the last one.

**Status: every screen is translated.** The shell (navigation, sign-in, search,
notifications and the account box, which is what every reader meets first), the
dashboard, the contract register, the validation queue, obligations, tasks,
contract requests, duplicate review, the audit log, data retention, the vendor
master, the ingestion log, value leakage, the bulk importer, My account
(including two-factor setup and the Word add-in), Reports & Search, Portfolio
intelligence, the counterparty record (history, compliance vault and risk
score), Repository AI, the report builder, AI governance, reminder rules, the
review queue, and the authoring suite — the drafting queue, the four ways to start a contract, the
template library, the redline inbox, signature tracking and the reviewer's
suggest-edits screen, the clause library and the redline review, the contract
record with its master-agreement, service-level, redaction and access panels,
and the validation and manual-entry screens around the contract form that four
screens share, the authoring workspace, and Admin Settings across all seven of
its tabs.

That includes the five pages that are not on the menu, which were the last to
be done and were missed for exactly that reason: reminder rules and the review
queue, both reached by link, and the three a person opens from an email with no
account at all — the vendor portal, the approval decision and the renewal
decision. Those three carry their own language switcher, because somebody who
cannot read the page has no sidebar to reach for and no stored preference to
fall back on.

The things still in English *inside* the translated pages are named below and
each is there for a reason: the words the server owns (a scope's description, a
prompt's name), the messages the server composes, and other people's product
names. A new page is translated the way these were —
[Translating a page](#translating-a-page) — and added to `TRANSLATED` in
`e2e/i18n.spec.js`, which is both the coverage record and the thing that stops
a finished page drifting back.

## How it works

`frontend/src/i18n/` is about 200 lines and has no dependency. `react-i18next`
would do this and more, but "more" is the problem: another package to vendor
into an air-gapped bundle, when almost everything it adds — plural rules, date
and number formatting, locale negotiation — the browser has had built in for
years as `Intl`. What is left is a lookup, an interpolation and a React
context.

```jsx
import { useI18n, useT } from '../i18n'

const t = useT()
t('nav.contracts')                                  // → "Contracts"
t('search.seeAll', { term: 'acme' })                // → placeholders
t('search.vendorContracts', { count: 4 })           // → plural forms

const { t, fmt, locale, setLocale } = useI18n()
fmt.date(contract.end_date)                         // in the reader's locale
fmt.number(1234567)                                 // 12,34,567 in en-IN
fmt.currency(50000, contract.currency)
```

**Keys are names, not English.** `t('nav.contracts')`, never `t('Contracts')`.
Using the English text as its own key reads better at the call site and then
silently unsets every translation the day somebody fixes a typo in it.

**Plurals come from `Intl.PluralRules`.** A catalogue entry can be
`{"one": "…", "other": "…"}`, and the form is chosen by the locale's own rules.
English and Hindi have two forms; Arabic has six and Polish has three. Writing
`count === 1 ? a : b` at a call site works until the day it has to be found
again in every file.

**A missing key falls back to English**, not to the key. A reader who meets an
English word understands less than they meant to; a reader who meets
`nav.contracts` thinks the application is broken.

## Adding a language

Three steps, no code:

1. Copy `frontend/src/i18n/en.json` to `xx.json` and translate the values.
   Leave the keys alone.
2. Import it in `frontend/src/i18n/index.js` and add it to `CATALOGUES` and to
   `LOCALES`, naming the language **in that language** — somebody looking for
   Hindi is looking for `हिन्दी`, not for "Hindi".
3. `npx vitest run src/i18n`.

That last step is the point of the whole arrangement. The tests check that the
new catalogue translates every English key, invents none of its own, keeps the
same placeholders in every string, and gives every plural entry an `other`
form. A key you forget is not a crash — it quietly serves English to somebody
who asked for your language, on one screen, until a person notices and reports
it. The tests notice instead.

Right-to-left scripts need CSS work that has not been done. Adding an Arabic
or Hebrew catalogue will translate the words and leave the layout mirrored the
wrong way.

## Translating a page

1. Add the strings to `en.json` with names that say where they belong:
   `contracts.filterByVendor`, not `label1`.
2. Translate them in every other catalogue. `npx vitest run src/i18n` names
   the ones you missed.
3. Replace the literals with `t('…')` in the page.
4. Route any `toLocaleString`/`toLocaleDateString` through `fmt`, which uses
   the reader's locale rather than the `'en-IN'` that 26 call sites had
   hardcoded.

Leave emoji and glyphs outside the string: `{GLYPH} {t('theme.dark')}`, so
every catalogue does not have to carry a copy of the picture.

**Translate the label, never the value.** A filter, a select or a status badge
shows a translated word and sends the server its own enum name:

```jsx
options={['VALIDATED', 'REJECTED'].map((v) => ({ value: v, label: t(`status.${v}`) }))}
```

Merging the two is the worst failure this feature has, because it does not look
like one: the filter still reads correctly and simply returns nothing, and an
empty register reads as "no contracts match" rather than as a bug.

**A fixed vocabulary the server owns gets a catalogue on this side.** Authoring
stages, risk bands, report columns, the register's own field names, the clause
taxonomy in `backend/app/services/clauses.py` and the clause attributes in
`backend/app/services/clause_attributes.py` all arrive as
English labels beside their keys. The pages ignore the label and translate the
key — `stage.DRAFT`, `risk.high`, `field.po_number`, `attr.notice_days` — with
a list of the keys that are known:

```jsx
const attrLabel = (key) => (ATTRIBUTE_KEYS.has(key) ? t(`attr.${key}`) : key.replace(/_/g, ' '))
```

The list is what makes a key the server adds later degrade into a readable
`notice days` rather than into `attr.notice_days` on somebody's screen. Where
the vocabulary is one an administrator can extend, such as the clause taxonomy,
the fallback is the words they typed — nobody else can know what "Schedule 7
Rebates" is called in another language. Free
text the server composed — an error message, a leakage finding's wording — is a
different problem and is [not translated](#backend-messages-are-not-translated).

**Some strings are not translated on purpose.** Repository AI's compare box
takes attribute names that the server matches against the contracts' own
wording, which is English — translating the default would leave a filter that
reads correctly and finds nothing, which is the failure described above. The
page says so in a line under the box rather than leaving a reader to work it
out.

Admin Settings has two more. The API token scopes come from
`/api-tokens/scopes` rather than being written out in the browser, deliberately
— so that a scope added to the server cannot go missing from the form that
grants it — and that same decision means there is no list of known keys to
translate them against, so the scope and the sentence beside it are marked
`data-i18n="data"`. The prompt and email-template pickers are the same: the
server names and describes each one, and a new prompt has to appear in the
picker the day it is added. Example values stay as they are too — a placeholder
of `contract_value, payment_term` is the field keys an administrator has to
type, and the suggested contract-type vocabulary (`NDA, MSA, SOW, …`) becomes
the values stored in the register, so translating it would have a Hindi
administrator creating Hindi contract types.

**Other people's product names are not English.** "Google Drive", "Microsoft
Teams" and "Active Directory" are what those panels are called in Hindi too.
The browser check keeps an explicit list of them (`PRODUCT_NAMES` in
`e2e/i18n.spec.js`) and strikes them out as whole phrases, so "Active
Directory" is exempt while a stray "Active" still fails.

**A heading that is really data says so.** Three shapes of it, all marked
`data-i18n="data"` so the browser check below skips them:

| Shape | Example |
| --- | --- |
| The whole heading | `/vendors/1` is titled with the counterparty's name |
| Part of one | "Suggest edits — *the draft's title*" |
| A whole subtree | the editor surface, which holds the contract's own headings |

Put it on the thing it applies to and only for a value that came out of the
database. Exempting the page instead would hide every real regression on it.

## What is checked

| Check | Where | Catches |
| --- | --- | --- |
| Every locale translates every English key | `src/i18n/i18n.test.js` | The silent one: your language quietly serving English. |
| No locale invents keys English lacks | same | Leftovers from a renamed key, which look like coverage. |
| Placeholders match English in both directions | same | A sentence rendered with a hole in it, or with `{name}` shown to the reader. |
| Every plural entry has an `other` form | same | A language whose forms your catalogue did not spell out. |
| Every `t()` key in the source exists in English | same | A typo at a call site, which renders the key. |
| The switcher changes the page, and the choice survives a reload | `e2e/i18n.spec.js` | The provider never mounted, or the preference never stored. |
| `<html lang>` follows the switcher | same | A screen reader pronouncing Devanagari as though it were English. |
| Nothing in the shell is left in English | same | A second copy of a string that only got converted once — which is exactly how the sidebar heading was missed. |
| A translated page's headings, column headers, field labels and bold pane titles stay translated | same | A page drifting back as it is edited. |
| …on every tab of a tabbed page, not just the one it opens on | same | Six of Admin Settings' seven tabs reverting with the suite green. |
| …including its buttons, not only its headings and labels | same | A toolbar, which is buttons and nothing else — the editor's had forty in English on a page that had been listed as done for weeks. |
| The three pages opened from an email stay translated, and each keeps its switcher | same | The screens an outsider reads, which no signed-in reader would ever notice had drifted. |
| A translated filter still sends the server's enum, not the label | same | A filter that looks right and quietly returns nothing. |
| No key names reach the screen | same | Anything that slipped past the above. |

Those browser checks run in a real browser because the unit tests would pass just as
happily if the provider were never mounted, the switcher never rendered, or
the choice never stored — which are the three ways this actually breaks.

## Backend messages are not translated

Validation errors, reminder emails and API failures are composed on the server
in English and shown as they arrive. A reader in Hindi gets a Hindi interface
and an English error message.

This is the honest limit of the current work, not an oversight: it needs the
server to know the reader's locale, a catalogue on that side too, and a
decision about what language a reminder email to a counterparty should be in —
which is a question about the business, not about the code.
