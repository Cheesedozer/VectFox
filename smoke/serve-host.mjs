/**
 * Installs this checkout into a SillyTavern/SillyBunny checkout and starts its server
 * on a throwaway data folder. Used by playwright.smoke.config.js.
 *
 * HOST_DIR   - host checkout with its npm dependencies installed (required)
 * SMOKE_PORT - port to listen on
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
if (!process.env.HOST_DIR) {
    console.error('Set HOST_DIR to a SillyTavern or SillyBunny checkout.');
    process.exit(1);
}
const host = path.resolve(process.env.HOST_DIR);
const target = path.join(host, 'public/scripts/extensions/third-party/VectFox');
const marker = path.join(target, '.vectfox-smoke');

// Only replace a copy that an earlier smoke run made, never somebody's real install.
if (fs.existsSync(target) && !fs.existsSync(marker)) {
    console.error(`${target} already exists and was not created by the smoke test. Use a separate host checkout.`);
    process.exit(1);
}
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(marker, '');

for (const name of ['index.js', 'manifest.json', 'vectfox.css', 'assets', 'backends', 'core', 'diagnostics', 'styles', 'ui', 'utils']) {
    fs.cpSync(path.join(root, name), path.join(target, name), { recursive: true });
}

// Auto-update would swap the files for the published version, and SillyBunny empties the folder meanwhile.
const manifestPath = path.join(target, 'manifest.json');
const { auto_update, homePage, ...manifest } = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 4));

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vectfox-smoke-'));
const server = spawn(process.execPath, [
    '--no-warnings', 'server.js',
    '--port', process.env.SMOKE_PORT,
    '--browserLaunchEnabled', 'false',
    '--dataRoot', path.join(data, 'data'),
    '--configPath', path.join(data, 'config.yaml'),
], { cwd: host, stdio: 'inherit' });

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
server.on('exit', code => {
    fs.rmSync(data, { recursive: true, force: true });
    process.exit(code ?? 0);
});
