import { defineConfig } from '@playwright/test';

const port = process.env.SMOKE_PORT || '8123';
process.env.SMOKE_PORT = port;

// "Does VectFox load?" check against a real host checkout: HOST_DIR=/path/to/host npm run test:smoke
export default defineConfig({
    testDir: './smoke',
    testMatch: '**/*.smoke.js',
    timeout: 90_000,
    workers: 1, // The tests share one server and its settings file.
    reporter: 'list',
    use: {
        actionTimeout: 15_000,
        baseURL: `http://127.0.0.1:${port}`,
        launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
    },
    webServer: {
        command: 'node smoke/serve-host.mjs',
        url: `http://127.0.0.1:${port}`,
        timeout: 120_000,
        reuseExistingServer: false,
        gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
    },
});
