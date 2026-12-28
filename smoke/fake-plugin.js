/** Stands in for the Similharity server plugin, so that tests can use collections without a database or an embedding model. */
const entry = (hash, name, text, keywords = []) => ({ hash, index: hash % 100, text, metadata: { name, text, keywords: keywords.map(k => ({ text: k, weight: 1 })) } });
const collection = (id, entries, models = [{ name: 'a', path: 'a', chunkCount: entries.length }]) =>
    ({ id, backend: 'vectra', source: 'transformers', model: 'a', models, entries });

export const sampleCollections = () => [
    collection('vf_lorebook_user_Vael_1700000000001', [
        entry(101, 'Harbour gate', 'The oldest gate in Vael. Its three keys belong to the harbourmaster, the crown and the guild.', ['harbour', 'keys']),
        entry(102, 'Merchant guild', 'The guild sets every price in the city.', ['guild']),
    ]),
    collection('vf_document_user_Lantern_Road_1700000000002', [
        entry(201, 'Storm', `The Petrel loses her mainmast. ${'Rain falls on the deck. '.repeat(20)}Maren drops one of the keys.`, ['storm', 'keys']),
        entry(202, 'The inn', 'You promise to walk the whole road with her.'),
        entry(203, '<b>Odd</b> name', 'An entry with <img src=x onerror=alert(1)> markup in it.'),
    ], [{ name: 'a', path: 'a', chunkCount: 3 }, { name: 'b', path: 'b', chunkCount: 1 }]),
    collection('vf_document_user_Winter_1700000000003', [entry(301, 'Snow', 'It snows for a month.')]),
    collection('vf_lorebook_somebodyelse_Secrets_1700000000004', [entry(401, 'Secret', 'Nobody may read the keys.')]),
];

/**
 * @param {object} [options]
 * @param {number} [options.delay] How long looking for collections takes, in ms
 * @param {{ running: boolean, connected: boolean }} [options.qdrant] Like the real plugin, it lists Qdrant's collections only
 *   once connected. Set connected to false to restart the server.
 */
export async function installFakePlugin(page, collections, { delay = 0, qdrant = { running: true, connected: false } } = {}) {
    const calls = [];
    await page.route('**/api/plugins/similharity/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname.split('/similharity/')[1];
        const body = request.method() === 'GET' ? {} : request.postDataJSON() ?? {};
        calls.push({ path, ...body });
        const own = collections.find(({ id }) => id === body.collectionId);
        const json = {
            health: () => ({ status: 'ok', version: '3.4.1' }),
            version: () => ({ pluginVersion: '3.4.1' }),
            'backend/health/qdrant': () => ({ healthy: qdrant.running && qdrant.connected }),
            collections: () => ({ success: true, qdrantScanned: qdrant.running && qdrant.connected, collections: collections.filter(({ backend }) => backend !== 'qdrant' || (qdrant.running && qdrant.connected)).map(({ entries, ...rest }) => ({ ...rest, chunkCount: entries.length })) }),
            'chunks/list': () => ({ success: true, items: own.entries.slice(0, body.limit ?? Infinity), total: own.entries.length }),
            // The most similar first: every entry with a letter in common would do here.
            'chunks/query': () => ({ success: true, results: own.entries.filter(({ text }) => /key/.test(text)).map((e, i) => ({ ...e, score: .82 - i * .2 })) }),
            'chunks/delete': () => { own.entries = own.entries.filter(({ hash }) => !body.hashes.map(String).includes(String(hash))); return { success: true }; },
            'chunks/purge': () => { collections.splice(collections.indexOf(own), 1); return { success: true }; },
        }[path];
        if (path === 'collections' && delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (path === 'backend/init/qdrant') {
            if (!qdrant.running) return route.fulfill({ status: 500, json: { error: 'fetch failed' } });
            qdrant.connected = true;
        }
        if (path === 'get-embedding') return route.fulfill({ status: 404, body: '' });
        await route.fulfill({ json: json && (own || !body.collectionId) ? json() : { success: true } });
    });
    return calls;
}
