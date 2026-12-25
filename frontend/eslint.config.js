import js from "@eslint/js";
import globals from "globals";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import jsxA11y from "eslint-plugin-jsx-a11y";

/**
 * Flat config for the SPA. The frontend had no lint configuration at all, so
 * the class of bug that hooks rules exist to catch — stale closures, effects
 * missing a dependency, a hook called conditionally — was invisible in review.
 *
 * Rules are set at the level the existing code can actually hold: correctness
 * rules are errors, and stylistic preferences are left out entirely so that a
 * failing lint run always means something is wrong.
 */
export default [
  { ignores: ["dist/**", "node_modules/**"] },
  js.configs.recommended,
  {
    // Playwright specs and build scripts run in Node, not the browser.
    files: ["e2e/**/*.js", "scripts/**/*.{js,mjs}", "*.config.js"],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ["**/*.{js,jsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.browser },
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      react,
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
      "jsx-a11y": jsxA11y,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Accessibility as errors, not warnings (R11). A label that is not tied
      // to its input, a click handler on a div, an image with no alternative
      // text: each one is a person who cannot use the page, and each is
      // cheapest to fix in the commit that introduces it. Warnings here would
      // accumulate the way the two below did.
      ...jsxA11y.flatConfigs.recommended.rules,
      // The default depth of 2 cannot see label text wrapped for layout —
      // `<label><input/><span><code>…</code></span></label>` reads as a label
      // with no text when it plainly has some. Three levels covers the nesting
      // this codebase uses and still catches a genuinely empty label.
      "jsx-a11y/label-has-associated-control": ["error", { depth: 3 }],
      // Three roles are focusable on purpose here, and the rule is right to
      // ask about each:
      //   separator — the ARIA window-splitter pattern. The authoring pane
      //     dividers drag with a mouse and move with the arrow keys, so they
      //     are controls, not scenery.
      //   tabpanel  — a panel that takes focus when its tab is chosen.
      //   region    — a *scrollable* region. A box that scrolls but cannot
      //     take focus is one a keyboard user can see the top of and nothing
      //     else, which is what axe's scrollable-region-focusable rule is for.
      //     The two rules pull in opposite directions and axe is the one
      //     describing a real person's problem.
      "jsx-a11y/no-noninteractive-tabindex": ["error", { roles: ["separator", "tabpanel", "region"] }],
      // Without this, every component referenced only from JSX looks unused to
      // no-unused-vars — which reported 96 dead imports that were nothing of
      // the kind. JSX references are references.
      "react/jsx-uses-vars": "error",
      // An unused argument is usually a signature being honoured; an unused
      // local is usually a leftover. Treat them differently.
      "no-unused-vars": ["error", {
        args: "none",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      }],
      // Fast refresh only works when a module exports components alone; this is
      // a warning because the fix is sometimes a file split.
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],

      // The two below are real findings kept as warnings so that a *failing*
      // lint run always means something new is broken. Both need refactoring
      // rather than a fix, and the counts are recorded in the review notes so
      // they stay visible instead of quietly becoming the norm:
      //   static-components   — a component declared inside another remounts on
      //                         every render, losing its state and focus.
      //   set-state-in-effect — cascading renders; usually derived state that
      //                         should be computed, not stored.
      "react-hooks/static-components": "warn",
      "react-hooks/set-state-in-effect": "warn",

      // A dialog built by hand is a dialog that cannot be closed from the
      // keyboard. Twenty-nine of them were, and exactly one handled Escape —
      // not because anybody decided the other twenty-eight should not, but
      // because each was copied from the last. `<Modal>` carries Escape, the
      // focus move, the focus trap and the focus restore; this stops the
      // thirtieth from being pasted in without them.
      "no-restricted-syntax": ["error", {
        selector: 'JSXAttribute[name.name="className"][value.value="modal-backdrop"]',
        message: "Use <Modal> from components/Modal rather than a raw .modal-backdrop — see the note in that file.",
      }],
    },
  },
  {
    // The one place the backdrop is allowed: the component every other dialog
    // now goes through.
    files: ["src/components/Modal.jsx"],
    rules: { "no-restricted-syntax": "off" },
  },
];
