/** "Storage status": whether the storage answers, how fast, and what failed since the page was loaded. */
import { extension_settings } from '../../../../extensions.js';
import { getBackendMetrics, probeBackendHealth } from '../backends/backend-manager.js';
import { button, esc, statsMarkup } from './console/form.js';
import { isWindowOpen, openWindow } from './console/shell.js';

const ID = 'VectFox_health_modal';
const REFRESH_MS = 5000;
const NAMES = { standard: 'Standard', qdrant: 'Qdrant' };

const nameOf = backend => NAMES[backend] ?? backend;
const getCurrentBackend = () => extension_settings.vectfox?.vector_backend || 'standard';

/** Asks the storage, then reads its numbers. */
async function check() {
    const name = getCurrentBackend();
    await probeBackendHealth(name, extension_settings.vectfox);
    const metrics = getBackendMetrics();
    return { ...metrics, name, current: metrics.backends.find(backend => backend.name === name) ?? {} };
}

const summary = ({ healthy, errors }) => (!healthy ? 'It does not answer.' : errors ? 'It answers, but some calls failed.' : 'It works.');

function formatAgo(timestamp) {
    if (!timestamp) return 'Never';
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return `${seconds} s ago`;
    return seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : `${Math.floor(seconds / 3600)} h ago`;
}

function statusMarkup({ name, current, uptimeFormatted, totalQueries, totalInserts, totalErrors, activeBackends }) {
    const ms = value => (value == null ? '-' : `${value} ms`);
    return `
        <div class="vf-loaded"><b>${esc(nameOf(name))}: ${summary(current)}</b>
            Checked ${formatAgo(current.lastHealthCheck)}. ${current.healthChecksFailed ? `${current.healthChecksFailed} checks failed so far.` : ''}</div>
        ${current.lastError ? `<p class="vf-warning">Last error, ${formatAgo(current.lastError.timestamp)}: ${esc(current.lastError.message)}</p>` : ''}
        <h3>How fast it searches</h3>
        ${statsMarkup([[ms(current.avgLatency || 0), 'Average'], [ms(current.minLatency), 'Fastest'], [ms(current.maxLatency), 'Slowest']])}
        <h3>Since the page was loaded</h3>
        ${statsMarkup([[current.queries ?? 0, 'Searches'], [current.inserts ?? 0, 'Saves'], [current.deletes ?? 0, 'Deletions'], [current.errors ?? 0, 'Errors'], [uptimeFormatted, 'Time']])}
        ${activeBackends.length > 1 ? `<p class="vf-note">All storages together (${activeBackends.map(backend => esc(nameOf(backend))).join(', ')}): ${totalQueries} searches, ${totalInserts} saves, ${totalErrors} errors.</p>` : ''}`;
}

export function openHealthDashboard() {
    let timer = 0;
    const root = openWindow({
        id: ID,
        title: 'Storage status',
        size: 'small',
        closeId: 'VectFox_health_close',
        body: '<p>Checking…</p>',
        footer: `<p>Checks again every ${REFRESH_MS / 1000} seconds</p>${button('VectFox_health_refresh', 'Check now')}`,
        onClose: () => clearInterval(timer),
    });
    const update = async () => {
        const status = await check();
        if (root.isConnected) root.querySelector('.vf-window-body').innerHTML = statusMarkup(status);
        if (!isWindowOpen(ID)) clearInterval(timer);
    };
    root.querySelector('#VectFox_health_refresh').addEventListener('click', update);
    timer = setInterval(update, REFRESH_MS);
    void update();
}

/** Shows the status next to its setting. */
export async function refreshIndicator() {
    const { current } = await check();
    document.getElementById('VectFox_health_status').textContent = summary(current);
}

export function initializeHealthDashboard() {
    $(document).on('click', '#VectFox_health_indicator', openHealthDashboard);
}
