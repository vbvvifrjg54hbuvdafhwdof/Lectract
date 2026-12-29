import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright E2E configuration for Lextract static Web / GitHub Pages builds.
 * Tests run against `vite preview` serving `dist/` under the configured subpath (BASE_PATH).
 *
 * NOTE: Not executed in headless containers without Chromium/Playwright binaries.
 * Executed automatically in GitHub Actions (.github/workflows/deploy.yml) before deploy.
 */
const BASE_PATH = process.env.BASE_PATH || '/lextract/';
const PORT = 4173;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL: `http://127.0.0.1:${PORT}${BASE_PATH}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    serviceWorkers: 'allow',
  },
  projects: [
    {
      name: 'desktop-chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: 'mobile-chromium',
      use: {
        ...devices['Pixel 7'],
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: {
    command: `bun run preview -- --port ${PORT} --host 127.0.0.1 --strictPort`,
    url: `http://127.0.0.1:${PORT}${BASE_PATH}`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
