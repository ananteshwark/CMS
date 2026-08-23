import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8000',
    },
  },
  // `vite preview` serves the built bundle. The browser E2E specs run against
  // this rather than the dev server on purpose: the failures they exist to
  // catch were build artefacts (a worker emitted as .mjs that the server had
  // no MIME type for), and the dev server cannot reproduce them.
  preview: {
    port: 4173,
    proxy: {
      '/api': 'http://localhost:8000',
    },
  },
  test: {
    // Unit tests live beside the code. e2e/ is Playwright — it imports
    // @playwright/test, which vitest cannot resolve, so it must not be
    // collected here.
    include: ['src/**/*.{test,spec}.{js,jsx}'],
  },
})
