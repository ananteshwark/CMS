# Accessibility conformance statement

**Standard:** WCAG 2.1 Level AA
**Scope:** the CMS web application (`frontend/`), all authenticated screens and
the sign-in page.
**Claim:** *partially conformant* — the criteria below are met, with the
exceptions listed under [Known gaps](#known-gaps).
**Basis:** automated checking in a real browser plus manual keyboard testing.
No assistive-technology user testing has been done; see [What this statement is
not](#what-this-statement-is-not).

"Partially conformant" is the honest word. A page can pass every automated
check and still be unusable — automated tooling catches roughly a third of
WCAG failures, and none of the judgement-based ones. What follows says which
criteria were actually verified and how, so a reader can weigh the claim rather
than take it.

## What was wrong

The application had never been checked. Linting the frontend for accessibility
for the first time produced **278 violations**, and they were not exotic:

| Problem | Count | What it meant |
| --- | --- | --- |
| `<label>` associated with no control | ~180 | A screen reader announced an unlabelled edit box. The browser e2e specs could not use `getByLabel` either, which is the same defect wearing a different hat. |
| Click handler on a `<div>` or `<span>` | ~50 | Not reachable by keyboard at all, and announced as text. |
| Dialogs with no Escape handler | 28 of 29 | Opened, took focus nowhere, could not be dismissed without a mouse. |
| Muted body text at 3.65:1 | throughout | Below the 4.5:1 floor for normal text. |
| No skip link | every page | Fifteen navigation links before the content, on every page, every time. |
| No announcement on navigation | every route change | The URL changed, React swapped the content, and for a screen-reader user nothing happened. |

## Criteria verified

| WCAG criterion | How it is met | How it is checked |
| --- | --- | --- |
| 1.1.1 Non-text content | Every image has alternative text; decorative artwork is `alt=""`. | `jsx-a11y/alt-text` as an error; axe. |
| 1.3.1 Info and relationships | Every control has a programmatic label. Grouped checkboxes and radios use `role="group"` with `aria-labelledby` rather than a `<label>` pointing at nothing. | `jsx-a11y/label-has-associated-control` as an error; axe; the e2e specs address the login form by label, so a regression fails the suite. |
| 1.4.3 Contrast (minimum) | Light theme: body text 15.3:1, muted text 5.43:1 (was 3.65:1), warning text 5.05:1. Dark theme: 13.9:1 and 6.38:1. | axe, in a browser, on six pages. Computed contrast cannot be linted. |
| 1.4.4 Resize text | Every font size is in `rem`, so the browser's text-size setting moves them. All 59 were in `px`, which that setting cannot touch — page zoom worked, text-only enlargement did nothing. Fixed-width boxes that hold text are in `rem` too, so the sidebar grows with its labels instead of spilling them over the page. | `accessibility.spec.js`, which asserts the text actually doubled *before* checking that nothing overflows — otherwise the second half passes for the wrong reason, which is how this went unnoticed. |
| 1.4.1 Use of colour | Links inside prose and table cells are underlined. Colour alone was carrying them at 2.19:1 against the surrounding text (2.31:1 in the dark theme), under the 3:1 that would let it. Navigation and toolbars are left alone — a column of links is not a text block. | axe's `link-in-text-block`, across every page. |
| 1.4.10 Reflow | No document-level horizontal scrolling at 320 CSS pixels on any checked page. The register tables are wider than that and scroll inside the main region, which is focusable, so their right-hand columns can be reached from the keyboard. | `accessibility.spec.js` at a 320px viewport; axe at the same size. |
| 1.4.11 Non-text contrast | Input borders 3.22:1 light / 3.61:1 dark, up from 1.56:1 and 1.72:1 — a boundary you had to know was there. Focus ring 6.97:1 / 6.03:1. | Computed against every surface the token is used on; axe does not check this one. |
| 2.1.1 Keyboard | No control is mouse-only: the handlers that sat on `<div>`s are on `<button>`s. The authoring pane dividers implement the ARIA window-splitter pattern and move with the arrow keys. | `jsx-a11y` interactive-element rules as errors; manual. |
| 2.1.2 No keyboard trap | Dialogs trap Tab deliberately — which is the required behaviour — and always release on Escape. | `accessibility.spec.js`, in a browser. |
| 2.4.1 Bypass blocks | A skip link is the first focusable element on every page and moves focus, not just scroll, to `<main>`. | `accessibility.spec.js`. |
| 2.4.2 Page titled | The document title is set per route. | `accessibility.spec.js`; `pageNames.test.js`. |
| 2.4.3 Focus order | Opening a dialog moves focus into it; closing returns focus to whatever opened it; navigating moves focus to the new content. | `accessibility.spec.js`. |
| 2.4.7 Focus visible | One global `:focus-visible` outline, in one place, that no later rule removes. Several of this stylesheet's own resets had been stripping the browser default. | Manual. |
| 3.3.2 Labels or instructions | As 1.3.1. | As 1.3.1. |
| 4.1.2 Name, role, value | Dialogs are `role="dialog" aria-modal="true"` with a name; toggles expose `aria-expanded`; the splitters expose `aria-valuenow`. | axe. |
| 4.1.3 Status messages | Route changes are announced in a polite live region. | `accessibility.spec.js`. |

## How it is enforced

Three layers, because each catches what the others cannot.

**Linting** (`frontend/eslint.config.js`) runs `eslint-plugin-jsx-a11y` as
**errors**, not warnings. Warnings are how 278 violations accumulated in the
first place. Static analysis is the only layer that sees a problem in the
commit that introduces it, and it is also the weakest: it cannot compute a
contrast ratio, cannot see a duplicate `id` produced by rendering a component
twice, and cannot tell whether a dialog can actually be closed.

One further rule is structural rather than advisory: a hand-written
`className="modal-backdrop"` is a lint **error**. All 30 dialogs go through
`components/Modal.jsx`, which carries Escape, the focus move, the focus trap
and the focus restore. The 28 broken dialogs were not 28 decisions; each was
copied from the one before it. The rule stops the thirty-first.

**Browser checks** (`frontend/e2e/accessibility.spec.js`) run
[axe-core](https://github.com/dequelabs/axe-core) against **every page**, under
the `wcag2a`, `wcag2aa`, `wcag21a` and `wcag21aa` tags, failing on `serious`
and `critical`. `minor` findings are reported but do not fail: they include
judgement calls a person should make, and a suite that cries wolf is a suite
people learn to ignore.

The six busiest pages get a test each, so a failure names the page. The other
twenty-eight are swept in one test that collects every failure before it
reports, rather than sending you round the loop once per page. Scanning only
the six left the rest unchecked, and the rest is where the remaining faults
were: row checkboxes with no label, a drafting editor that announced itself as
an unnamed edit box, contract text that scrolled but could not take focus, and
links in prose set apart from the text around them by colour alone at 2.19:1.

**Behavioural tests**, in the same file, cover the three things axe has no
opinion about: that a dialog closes on Escape and gives focus back, that the
skip link moves focus, and that navigating between pages puts focus in the new
content and announces it.

That last test exists because of something worth recording. Chromium focuses
the target of a fragment link whether or not the target is focusable, so the
skip-link test passed with `tabIndex={-1}` stripped off `<main>` — it could not
fail. Firefox and Safari do not do that, and neither does the programmatic
`main.focus()` that every in-app navigation depends on. The navigation test
fails when the attribute is removed; the skip-link test does not.

The resize check nearly went the same way. Doubling the root font size and
looking for clipped text reported every page clean — because every font size
was in `px`, the root size moved nothing, and there was no enlarged text to
clip. A check that cannot observe the thing it is checking reports success.
It now asserts the text actually doubled before it looks at what overflows.

## Known gaps

Stated plainly, because a conformance claim without them is not worth reading.

- **No assistive-technology testing.** Nobody has driven this with NVDA, JAWS
  or VoiceOver. Announcements are verified as *present in the accessibility
  tree*, which is not the same as *sensible when read aloud*.
- **The PDF viewer.** Risk shading is drawn as an overlay on a rendered page
  image. The extracted-text view beside it carries the same content as text and
  is the accessible path; the overlay itself is not.
- **1.2.x (time-based media)** does not apply: there is no audio or video.
- **Charts** convey information by colour and position and have no textual
  equivalent yet.

## What this statement is not

It is not a VPAT, and it is not a claim of full conformance. It records what
was checked, by what means, and what was left. The gaps above are the honest
next items, roughly in the order they would be worth doing.

## Running the checks

```bash
cd frontend
npx eslint .                 # static; must be 0 errors
npx vitest run               # unit, includes page-name mapping
```

The browser checks need a running application; see
[`frontend/e2e/README.md`](../frontend/e2e/README.md) for the four steps, then:

```bash
BASE_URL=http://localhost:4173 PW_CHROMIUM_PATH=/opt/pw-browsers/chromium \
  npx playwright test -c e2e/playwright.config.js accessibility.spec.js
```
