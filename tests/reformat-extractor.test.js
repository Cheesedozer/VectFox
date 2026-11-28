/**
 * Unit tests for core/reformat-extractor.js
 *
 * Covers the parts that are risky to get wrong and aren't exercised by
 * reformat-schema.test.js: batching, the ledger of entries written so far
 * (new entries vs. {"op": "extend"} additions), malformed-reply salvage,
 * retry-vs-fatal-error provider-call behavior, the end-of-run coverage
 * check, and the expandOversizedChunk() accept-time fallback. Mocks ST globals + fetch —
 * same convention as chunk-metadata-persistence.test.js.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../../script.js', () => ({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));

vi.mock('../core/api-keys.js', () => ({
    getOpenRouterApiKey: () => 'mock-masked-key',
    getCustomApiKey: () => 'mock-masked-key',
}));

// core/log.js reads extension_settings for verbosity/domain gating — mock the
// same way chunk-metadata-persistence.test.js mocks it for collection-metadata.js.
vi.mock('../../../../extensions.js', () => ({
    extension_settings: { vectfox: {} },
}));

import { reformatDocument, expandOversizedChunk, mergeDuplicateEntities, linkSubEntriesToParents, splitToFit } from '../core/reformat-extractor.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockChatCompletionResponse(entries, finishReason = 'stop') {
    return {
        ok: true,
        status: 200,
        json: async () => ({
            choices: [{
                message: { content: JSON.stringify(entries) },
                finish_reason: finishReason,
            }],
        }),
    };
}

function extractPrompt(fetchCallArgs) {
    const body = JSON.parse(fetchCallArgs[1].body);
    return body.messages.map(m => m.content).join('\n\n');
}

function baseSettings(overrides = {}) {
    return {
        summarize_provider: 'openrouter',
        summarize_model: 'test/mock-model',
        reformat_batch_chars: 150,
        reformat_concurrency: 1, // deterministic call ordering for assertions
        reformat_timeout_ms: 5000,
        reformat_retry_base_delay_ms: 5,
        // These suites pin the batched extraction path; whole-document mode,
        // Pass 0 planning, and selective polish each have their own suites below.
        reformat_single_pass: false,
        reformat_enable_planning_pass: false,
        reformat_enable_polish_pass: false,
        ...overrides,
    };
}

beforeEach(() => {
    vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Oversized-section batching
// ---------------------------------------------------------------------------

describe('reformatDocument — batching', () => {
    it('splits an oversized section into continuation batches that see the entries written before them', async () => {
        const doc = [
            '# Intro',
            '',
            'Short intro paragraph.',
            '',
            '## Roster',
            '',
            '***Hero A*** leads a squad. This sentence pads the section well past the tiny test budget so it must split across multiple calls.',
            '',
            '***Hero B*** leads another squad. This sentence pads the section well past the tiny test budget so it must split across multiple calls.',
            '',
            '***Hero C*** leads a third squad. This sentence pads the section well past the tiny test budget so it must split across multiple calls.',
        ].join('\n');

        let callCount = 0;
        const fetchMock = vi.fn(async () => {
            callCount++;
            // Each call "discovers" one new hero — mirrors what a real model would do.
            return mockChatCompletionResponse([
                { entry_type: 'character', name: `Hero-${callCount}`, aliases: [], affiliation: '', relationships: [], keywords: [], body: `Body for call ${callCount}.` },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings() });

        expect(result.chunks.length).toBeGreaterThanOrEqual(2);
        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);

        // At least one call after the first must be a continuation that shows
        // the entries written so far — proves the oversized-section splitter
        // fired and the earlier output was carried forward.
        const prompts = fetchMock.mock.calls.map(extractPrompt);
        expect(prompts[0]).not.toContain('ENTRIES WRITTEN SO FAR');
        const continuationPrompts = prompts.filter(p => /continues section "## Roster"/.test(p));
        expect(continuationPrompts.length).toBeGreaterThanOrEqual(1);
        // entries from the earlier parts of the same section are shown in full
        expect(continuationPrompts[continuationPrompts.length - 1]).toMatch(/ENTRIES WRITTEN SO FAR:[\s\S]*- Hero-\d+ \[character\]\nBody for call \d+\./);
        // every batch knows where it sits in the document
        expect(continuationPrompts[0]).toContain('comes from this place in the document: Intro › Roster');

        vi.unstubAllGlobals();
    });

    it('runs a short document as a single batch with no continuation note', async () => {
        const doc = '# Topic\n\nOne short paragraph, well under the batch budget.';
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([
            { entry_type: 'concept', name: 'Topic', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'One short paragraph.' },
        ]));
        vi.stubGlobal('fetch', fetchMock);

        const progressCalls = [];
        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000 }),
            onProgress: (done, total, phase) => progressCalls.push([done, total, phase]),
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.chunks).toHaveLength(1);
        expect(result.chunks[0].name).toBe('Topic');
        expect(progressCalls).toEqual([[1, 1, 'extract']]);

        vi.unstubAllGlobals();
    });

    it('surfaces a truncated completion (finish_reason=length) as a warning without dropping the whole run', async () => {
        const doc = '# Topic\n\nSome content.';
        const fetchMock = vi.fn(async () => mockChatCompletionResponse(
            [{ entry_type: 'concept', name: 'Topic', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Some content.' }],
            'length',
        ));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(result.chunks).toHaveLength(1);
        expect(result.warnings.some(w => /truncated/i.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Retry vs. fatal-error behavior
// ---------------------------------------------------------------------------

describe('reformatDocument — provider call resilience', () => {
    it('retries a transient HTTP failure and succeeds on the second attempt', async () => {
        const doc = '# Topic\n\nSome content.';
        let attempt = 0;
        const fetchMock = vi.fn(async () => {
            attempt++;
            if (attempt === 1) {
                return { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'temporarily down' };
            }
            return mockChatCompletionResponse([
                { entry_type: 'concept', name: 'Topic', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Some content.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000 }),
        });

        expect(attempt).toBe(2);
        expect(result.chunks).toHaveLength(1);
        expect(result.batchesFailed).toBe(0);

        vi.unstubAllGlobals();
    });

    it('does not retry and aborts the whole run on missing model config (fatal error)', async () => {
        const doc = '# Topic\n\nSome content.';
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([]));
        vi.stubGlobal('fetch', fetchMock);

        const settings = baseSettings({ reformat_batch_chars: 6000 });
        settings.summarize_model = ''; // no model anywhere → missing_model fatal error

        await expect(
            reformatDocument({ text: doc, contentType: 'document', settings })
        ).rejects.toThrow(/No model configured/);
        expect(fetchMock).not.toHaveBeenCalled();

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Duplicate-entity merge
// ---------------------------------------------------------------------------

describe('mergeDuplicateEntities', () => {
    const gestapo = (overrides = {}) => ({
        entry_type: 'organization',
        name: 'Gestapo',
        aliases: [],
        affiliation: '',
        relationships: [],
        keywords: [],
        body: 'Base body.',
        _nameGrounded: true,
        _ungroundedAliases: [],
        _ungroundedKeywords: [],
        ...overrides,
    });

    it('merges same-name records of the same entry_type, unioning fields with bodies merged losslessly', () => {
        const merged = mergeDuplicateEntities([
            gestapo({
                affiliation: 'The Reich',
                relationships: [{ target: 'Schutzstaffel', type: 'parent organization' }],
                keywords: ['secret police'],
                body: 'Short body.',
            }),
            gestapo({
                name: 'gestapo', // case-insensitive match
                keywords: ['Secret Police', 'terror'],
                body: 'This is the much longer body describing the Gestapo in detail across the document.',
                _nameGrounded: false,
            }),
            gestapo({
                relationships: [
                    { target: 'Schutzstaffel', type: 'parent organization' }, // duplicate — dropped
                    { target: 'Oberkatze', type: 'answers to' },
                ],
            }),
        ]);

        expect(merged).toHaveLength(1);
        const g = merged[0];
        expect(g.name).toBe('Gestapo'); // first occurrence wins
        expect(g.affiliation).toBe('The Reich'); // first non-empty
        expect(g.relationships).toEqual([
            { target: 'Schutzstaffel', type: 'parent organization' },
            { target: 'Oberkatze', type: 'answers to' },
        ]);
        expect(g.keywords).toEqual(['secret police', 'terror']); // case-insensitive union
        // longer body leads; the shorter bodies' non-duplicate prose survives too
        expect(g.body).toMatch(/^This is the much longer body/);
        expect(g.body).toContain('Short body.');
        expect(g._nameGrounded).toBe(true); // OR across copies
    });

    it('merges bodies losslessly: complementary facts from both copies survive, contained prose is not duplicated', () => {
        const merged = mergeDuplicateEntities([
            gestapo({
                body: 'The Gestapo conducts political investigations across the Reich. It reports directly to Oberkatze.',
            }),
            gestapo({
                body: 'The Gestapo conducts political investigations across the Reich. Its budget of 40 million marks is the largest of any security agency.',
            }),
        ]);

        expect(merged).toHaveLength(1);
        const body = merged[0].body;
        // both unique facts present exactly once
        expect(body).toContain('It reports directly to Oberkatze.');
        expect(body).toContain('budget of 40 million marks');
        // the shared sentence is not duplicated
        expect(body.match(/conducts political investigations/g)).toHaveLength(1);
    });

    it('drops a shorter body entirely when it is already contained in the longer one', () => {
        const longBody = 'The Gestapo conducts political investigations. It operates outside procedural constraints.';
        const merged = mergeDuplicateEntities([
            gestapo({ body: longBody }),
            gestapo({ body: 'The Gestapo conducts political investigations.' }),
        ]);
        expect(merged[0].body).toBe(longBody);
    });

    it('merges via alias bridge and records the divergent name as an alias', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'IG Tatzen' }),
            gestapo({ name: 'IG Tatzen conglomerate', aliases: ['IG Tatzen'] }),
        ]);

        expect(merged).toHaveLength(1);
        expect(merged[0].name).toBe('IG Tatzen');
        expect(merged[0].aliases).toContain('IG Tatzen conglomerate');
        // the merged record's own name must not appear in its aliases
        expect(merged[0].aliases.map(a => a.toLowerCase())).not.toContain('ig tatzen');
    });

    it('merges same-name records even when the model typed them differently', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'Gender Identity Card', entry_type: 'item', body: 'Cards are cream for women.' }),
            gestapo({ name: 'Gender Identity Card', entry_type: 'concept', body: 'Cards are gray for men.' }),
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0].entry_type).toBe('item');
        expect(merged[0].body).toContain('gray for men');
    });

    it('does NOT merge records of different entry_types through an alias alone', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'Texas', entry_type: 'location', aliases: ['Red States'] }),
            gestapo({ name: 'Red States', entry_type: 'concept' }),
        ]);
        expect(merged).toHaveLength(2);
    });

    it('matches names ignoring a leading "the" and a trailing (ACRONYM)', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'The Gender War', entry_type: 'concept', body: 'Fought from 1974.' }),
            gestapo({ name: 'Gender War', entry_type: 'concept', body: 'Ended in 1978.' }),
            gestapo({ name: 'GARS', entry_type: 'concept', body: 'A registry.' }),
            gestapo({ name: 'Gender Authentication Registry System (GARS)', entry_type: 'organization', body: 'Created in 1983.' }),
        ]);
        expect(merged.map(r => r.name)).toEqual(['The Gender War', 'GARS']);
        expect(merged[1].aliases).toContain('Gender Authentication Registry System (GARS)');
        expect(merged[1].body).toContain('Created in 1983.');
    });

    it('never merges a hidden truth into a public entry', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'GAMA', body: 'Officially tracks men only.' }),
            gestapo({ name: 'GAMA', hidden: true, body: 'Secretly tracks everyone.' }),
        ]);
        expect(merged).toHaveLength(2);
        expect(merged.map(r => Boolean(r.hidden))).toEqual([false, true]);
    });

    it('folds a "<Section>: <Thing>" record into the entry named <Thing>, keeping the plain name', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'The Settlement: Texas', entry_type: 'location', body: 'Texas leads the Red States.' }),
            gestapo({ name: 'Texas', entry_type: 'location', body: 'Texas police use force often.' }),
            gestapo({ name: 'Bulwark: Hidden truth', hidden: true, body: 'Her form is killing her.' }),
            gestapo({ name: 'Solaris: Hidden truth', hidden: true, body: 'He fears fire.' }),
        ]);
        expect(merged.map(r => r.name)).toEqual(['Texas', 'Bulwark: Hidden truth', 'Solaris: Hidden truth']);
        expect(merged[0].body).toContain('leads the Red States');
        expect(merged[0].aliases).toContain('The Settlement: Texas');
    });

    it('does not cut sentences at abbreviations such as "Dr." when merging bodies', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ name: 'Theory', entry_type: 'concept', body: 'The theory holds that men cannot mature past fifteen. Its raw data was never published.' }),
            gestapo({ name: 'Theory', entry_type: 'concept', body: 'It began with a 1981 study led by Dr. Ingrid Halvorsen. In Blue States it frames men as impaired.' }),
        ]);
        expect(merged[0].body).toContain('led by Dr. Ingrid Halvorsen.');
        expect(merged[0].body).not.toMatch(/Dr\. In Blue/);
    });

    it('drops a restated sentence but keeps one that adds a new name or number', () => {
        const merged = mergeDuplicateEntities([
            gestapo({ body: 'The Federal Commission on the War Record maintains the official history of the Gender War, though parts of its 1974 archive remain sealed.' }),
            gestapo({ body: 'The Federal Commission on the War Record maintains the official history of the Gender War. The Commission was founded in 1980.' }),
        ]);
        const body = merged[0].body;
        expect(body.match(/maintains the official history/g)).toHaveLength(1);
        expect(body).toContain('founded in 1980');
    });

    it('leaves distinct entities untouched and preserves order', () => {
        const input = [gestapo({ name: 'A' }), gestapo({ name: 'B' }), gestapo({ name: 'C' })];
        const merged = mergeDuplicateEntities(input);
        expect(merged.map(r => r.name)).toEqual(['A', 'B', 'C']);
    });
});

describe('reformatDocument — ledger of entries written so far', () => {
    const doc = [
        '# Security Apparatus',
        '',
        'The Gestapo conducts political investigations. This sentence pads the section well past the tiny test budget so it must split into more than one batch for the test.',
        '',
        '# Legal System',
        '',
        'The Gestapo also appears here with different details entirely. This sentence pads the section well past the tiny test budget so it must split into more than one batch.',
    ].join('\n');
    const gestapo = (body, extra = {}) => ({ entry_type: 'organization', name: 'Gestapo', aliases: [], affiliation: '', relationships: [], keywords: [], body, ...extra });

    it('runs batches one at a time and shows each one the entries written before it', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const fetchMock = vi.fn(async (url, opts) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise(r => setTimeout(r, 5));
            inFlight--;
            const prompt = JSON.parse(opts.body).messages.map(m => m.content).join('\n\n');
            return prompt.includes('ENTRIES WRITTEN SO FAR')
                ? mockChatCompletionResponse([{ op: 'extend', name: 'Gestapo', body: 'The Gestapo also runs the courts.', aliases: ['Secret State Police'], keywords: ['courts'], relationships: [] }])
                : mockChatCompletionResponse([gestapo('The Gestapo conducts political investigations.')]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_concurrency: 4 }) });

        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(maxInFlight).toBe(1);
        // the second batch mentions the Gestapo, so its entry is shown in full
        const second = extractPrompt(fetchMock.mock.calls[1]);
        expect(second).toContain('- Gestapo [organization]\nThe Gestapo conducts political investigations.');

        // the extension was folded into the one existing entry
        expect(result.chunks).toHaveLength(1);
        expect(result.chunks[0].body).toContain('conducts political investigations');
        expect(result.chunks[0].body).toContain('also runs the courts');
        expect(result.chunks[0].aliases).toContain('Secret State Police');
        expect(result.chunks[0].keywords).toContain('courts');
        // nothing had to be merged after the fact
        expect(result.warnings.some(w => /Merged \d+ duplicate/i.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });

    it("shows later batches only the names with reformat_ledger_detail: 'names'", async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([gestapo('The Gestapo conducts political investigations.')]));
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_ledger_detail: 'names' }) });

        const second = extractPrompt(fetchMock.mock.calls[1]);
        expect(second).toContain('ENTRIES WRITTEN SO FAR:\n- Gestapo [organization]\n\nTEXT:');

        vi.unstubAllGlobals();
    });

    it('folds a repeated "new" entry into the existing one instead of duplicating it', async () => {
        let callCount = 0;
        const fetchMock = vi.fn(async () => {
            callCount++;
            return mockChatCompletionResponse([gestapo(`Body from call ${callCount} with fact number ${callCount * 100}.`)]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings() });

        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(result.chunks).toHaveLength(1);
        expect(result.chunks[0].body).toContain('fact number 100');
        expect(result.chunks[0].body).toContain('fact number 200');

        vi.unstubAllGlobals();
    });

    it('keeps an extension that names no existing entry as a new entry', async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([
            gestapo('The Gestapo conducts political investigations.'),
            { op: 'extend', name: 'Kripo', entry_type: 'organization', body: 'The Kripo handles ordinary crime.' },
            { op: 'extend', name: 'Nobody', aliases: ['No One'] }, // nothing to store without a body
        ]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: '# One\n\nThe Gestapo and the Kripo.', contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(result.chunks.map(c => c.name)).toEqual(['Gestapo', 'Kripo']);

        vi.unstubAllGlobals();
    });

    it('a failed batch is skipped and later batches still see the earlier entries', async () => {
        let call = 0;
        const fetchMock = vi.fn(async () => {
            call++;
            if (call === 1) return mockChatCompletionResponse([gestapo('The Gestapo conducts political investigations.')]);
            return { ok: false, status: 400, statusText: 'bad request', text: async () => 'rejected' };
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings() });

        expect(result.chunks).toHaveLength(1);
        expect(result.batchesFailed).toBeGreaterThanOrEqual(1);
        expect(result.warnings.some(w => /failed/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    }, 30000);
});

// ---------------------------------------------------------------------------
// Malformed replies
// ---------------------------------------------------------------------------

describe('reformatDocument — malformed model replies', () => {
    const entry = (name, extra = {}) => ({ entry_type: 'concept', name, aliases: [], affiliation: '', relationships: [{ target: 'Topic', type: 'is part of' }], keywords: ['a', 'b'], body: `${name} body.`, ...extra });
    const rawReply = (content, finishReason = 'stop') => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: finishReason }] }) });
    // One stray ")" inside the second entry makes the whole array invalid JSON
    // (the shape of a real Claude Haiku reply that used to lose 25 of 26 entries).
    const broken = '```json\n' + JSON.stringify([entry('Alpha'), entry('Beta'), entry('Gamma'), entry('Delta')], null, 0)
        .replace('"name":"Beta","aliases":[]', '"name":"Beta","aliases":[])') + '\n```';
    const doc = '# Topic\n\nAlpha, Beta, Gamma and Delta.';

    it('asks again and uses the second reply when it is valid', async () => {
        let call = 0;
        const fetchMock = vi.fn(async () => (++call === 1
            ? rawReply(broken)
            : mockChatCompletionResponse([entry('Alpha'), entry('Beta'), entry('Gamma'), entry('Delta')])));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(result.chunks.map(c => c.name)).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta']);
        expect(result.warnings.some(w => /malformed/.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });

    it('salvages every readable entry and warns when the reply is malformed twice', async () => {
        const fetchMock = vi.fn(async () => rawReply(broken));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        // only the entry holding the stray character is lost
        expect(result.chunks.map(c => c.name)).toEqual(['Alpha', 'Gamma', 'Delta']);
        expect(result.batchesFailed).toBe(0);
        expect(result.warnings.some(w => /malformed twice; 3 entries were recovered/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });

    it('accepts an empty array from a batch that adds nothing', async () => {
        const fetchMock = vi.fn(async () => rawReply('[]'));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.chunks).toEqual([]);
        expect(result.batchesFailed).toBe(0);

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Coverage check (under-extraction guardrail, report only)
// ---------------------------------------------------------------------------

describe('reformatDocument — coverage check', () => {
    // Mirrors the observed real-world failure: the model wrote up the first
    // subsection and dropped the second.
    const doc = [
        '# Male Sympathizers',
        '',
        '## Definition and Organizational Structure',
        '',
        'Male Sympathizers are a decentralized network of female citizens advocating equality. They communicate through encrypted messaging and library book marginalia.',
        '',
        '## Social Stigmatization and Pejorative Terms',
        '',
        'The linguistic arsenal includes "male-lover", "gender traitor", "softhead", and youth slang like "moid-simp" and "equality-pilled".',
    ].join('\n');

    const thinEntry = {
        entry_type: 'organization', name: 'Male Sympathizers', aliases: [], affiliation: '',
        relationships: [], keywords: [],
        body: 'Male Sympathizers are a decentralized network of female citizens advocating equality. They communicate through encrypted messaging and library book marginalia.',
    };
    const fullEntry = {
        entry_type: 'concept', name: 'Male Sympathizers: Social Stigmatization and Pejorative Terms',
        aliases: [], affiliation: '',
        relationships: [{ target: 'Male Sympathizers', type: 'is part of' }], keywords: [],
        body: 'The linguistic arsenal against sympathizers includes "male-lover", "gender traitor", "softhead", and youth slang like "moid-simp" and "equality-pilled".',
    };

    it('reports an under-covered paragraph as a warning without another LLM call', async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([thinEntry]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.chunks).toHaveLength(1);
        const warning = result.warnings.find(w => /^Coverage check: 1 paragraph/.test(w));
        expect(warning).toContain('"Social Stigmatization and Pejorative Terms"');
        expect(warning).toContain('male-lover');

        vi.unstubAllGlobals();
    });

    it('counts facts that a later batch put into any entry', async () => {
        let call = 0;
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([++call === 1 ? thinEntry : fullEntry]));
        vi.stubGlobal('fetch', fetchMock);

        // a small batch size puts the two subsections in different calls
        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 260 }) });

        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(result.warnings.some(w => /Coverage check/.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });

    it('can be disabled via reformat_enable_repair_pass: false', async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([thinEntry]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000, reformat_enable_repair_pass: false }),
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.warnings.some(w => /Coverage check/.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });

    it('says nothing when every paragraph is covered', async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([thinEntry, fullEntry]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.chunks).toHaveLength(2);
        expect(result.warnings.some(w => /Coverage check/.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Batching edge cases: header-less text, author notes, sub-entry links
// ---------------------------------------------------------------------------

describe('splitToFit', () => {
    it('splits a single line with no punctuation (a transcript) at spaces', () => {
        const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
        const pieces = splitToFit(words, 200);
        expect(pieces.length).toBeGreaterThan(5);
        expect(pieces.every(p => p.length <= 200)).toBe(true);
        expect(pieces.join(' ')).toBe(words);
    });

    it('prefers line breaks over sentence and word boundaries', () => {
        const text = Array.from({ length: 30 }, (_, i) => `Line ${i} has a few words.`).join('\n');
        const pieces = splitToFit(text, 120);
        expect(pieces.every(p => p.length <= 120)).toBe(true);
        expect(pieces.every(p => p.split('\n').every(l => /^Line \d+ has a few words\.$/.test(l)))).toBe(true);
    });

    it('hard-cuts a run of text with no spaces at all', () => {
        const pieces = splitToFit('一'.repeat(1000), 300);
        expect(pieces.map(p => p.length)).toEqual([300, 300, 300, 100]);
    });
});

describe('reformatDocument — batching of header-less text', () => {
    it('splits a long single-line transcript into many batches with a short continuation title', async () => {
        const transcript = Array.from({ length: 300 }, (_, i) => `so um this is spoken word number ${i}`).join(' ');
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([
            { entry_type: 'concept', name: 'Talk', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Spoken words.' },
        ]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: transcript,
            contentType: 'youtube',
            settings: baseSettings({ reformat_batch_chars: 1000, reformat_enable_repair_pass: false }),
        });

        expect(result.totalBatches).toBeGreaterThan(5);
        const prompts = fetchMock.mock.calls.map(extractPrompt);
        expect(prompts.every(p => p.length < 10500)).toBe(true);
        expect(prompts[1]).toMatch(/continues section "so um this is spoken word number 0[^"]{0,80}…"/);
        expect(prompts[0]).toMatch(/NOTE: This TEXT is a video transcript/);

        vi.unstubAllGlobals();
    });
});

describe('reformatDocument — author-note sections', () => {
    it('skips Settings / Canon log sections and their subsections, and says so', async () => {
        const doc = [
            '# World',
            '## Settings',
            '- **Voice:** sardonic-unique-marker',
            '## Canon log',
            '### Open questions',
            '- What started the war?',
            '## Setting',
            'The world is a frozen archipelago.',
        ].join('\n');
        const fetchMock = vi.fn(async () => mockChatCompletionResponse([
            { entry_type: 'location', name: 'The archipelago', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'A frozen archipelago.' },
        ]));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        const prompt = extractPrompt(fetchMock.mock.calls[0]);
        expect(prompt).toContain('frozen archipelago');
        expect(prompt).not.toContain('sardonic-unique-marker');
        expect(prompt).not.toContain('What started the war?');
        expect(result.warnings).toContain('Skipped author-note section(s): "Settings", "Canon log".');

        vi.unstubAllGlobals();
    });
});

describe('linkSubEntriesToParents', () => {
    it('links "<Parent>: <Part>" entries to an existing parent once', () => {
        const records = [
            { name: 'The Ashen Circle', aliases: [], relationships: [] },
            { name: 'The Ashen Circle: Membership', aliases: [], relationships: [] },
            { name: 'Ashen Circle: Laws', aliases: [], relationships: [{ target: 'The Ashen Circle', type: 'governs' }] },
            { name: 'Nobody: Orphan', aliases: [], relationships: [] },
        ];
        expect(linkSubEntriesToParents(records)).toBe(1);
        expect(records[1].relationships).toEqual([{ target: 'The Ashen Circle', type: 'is part of' }]);
        expect(records[2].relationships).toHaveLength(1);
        expect(records[3].relationships).toEqual([]);
    });

    it('links through an alias, keeping the parent as written in the name', () => {
        const records = [
            { name: 'The United States after the Gender War', aliases: ['The Settlement'], relationships: [] },
            { name: 'The Settlement: Daily life', aliases: [], relationships: [] },
        ];
        linkSubEntriesToParents(records);
        expect(records[1].relationships).toEqual([{ target: 'The Settlement', type: 'is part of' }]);
    });
});

describe('reformatDocument — linking pass name cleanup', () => {
    it('resolves names that carry a copied "[type]" or "also called" annotation and ignores self-links', async () => {
        const doc = '# Law\n\nExecutions are held in Victory Plaza.';
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages[0].content;
            if (prompt.includes('ENTRIES:')) {
                return mockChatCompletionResponse([
                    { source: 'Capital Punishment [concept]', target: 'Victory Plaza (also called: Times Square)', type: 'is carried out in' },
                    { source: 'Victory Plaza', target: 'Times Square', type: 'is' },
                ]);
            }
            return mockChatCompletionResponse([
                { entry_type: 'location', name: 'Victory Plaza', aliases: ['Times Square'], affiliation: '', relationships: [], keywords: [], body: 'An execution venue.' },
                { entry_type: 'concept', name: 'Capital Punishment', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Applies broadly.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000, reformat_enable_linking_pass: true }),
        });

        expect(result.chunks.find(c => c.name === 'Capital Punishment').relationships)
            .toEqual([{ target: 'Victory Plaza', type: 'is carried out in' }]);
        expect(result.chunks.find(c => c.name === 'Victory Plaza').relationships).toEqual([]);
        expect(result.warnings.some(w => /Linking pass/.test(w))).toBe(false);

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Optional cross-batch linking pass
// ---------------------------------------------------------------------------

describe('reformatDocument — linking pass', () => {
    const doc = '# Law\n\nExecutions are held in Victory Plaza as public spectacle.';

    const extractionEntities = [
        {
            entry_type: 'location', name: 'Victory Plaza', aliases: ['Times Square'], affiliation: '',
            relationships: [], keywords: [], body: 'Victory Plaza is an execution venue.',
        },
        {
            entry_type: 'concept', name: 'Capital Punishment', aliases: [], affiliation: '',
            relationships: [], keywords: [], body: 'Capital punishment applies broadly.',
        },
    ];

    it('is off by default — no linking calls, no ENTRIES prompts', async () => {
        const fetchMock = vi.fn(async () => mockChatCompletionResponse(extractionEntities));
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: doc, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(extractPrompt(fetchMock.mock.calls[0])).not.toContain('ENTRIES:');

        vi.unstubAllGlobals();
    });

    it('when enabled, revisits each batch with the entity catalog and applies resolvable triples (canonicalizing names), dropping unresolvable ones', async () => {
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages[0].content;
            if (prompt.includes('ENTRIES:')) {
                return mockChatCompletionResponse([
                    // resolvable: target given in lowercase + source by alias — both must canonicalize
                    { source: 'capital punishment', target: 'times square', type: 'site of executions' },
                    // duplicate of the above after canonicalization — must not double-apply
                    { source: 'Capital Punishment', target: 'Victory Plaza', type: 'site of executions' },
                    // the inverse of an existing link — skipped, one direction is enough
                    { source: 'Victory Plaza', target: 'Capital Punishment', type: 'hosts' },
                    // unresolvable source — must be dropped, not crash
                    { source: 'Nonexistent Entity', target: 'Victory Plaza', type: 'x' },
                ]);
            }
            return mockChatCompletionResponse(extractionEntities);
        });
        vi.stubGlobal('fetch', fetchMock);

        const progressCalls = [];
        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000, reformat_enable_linking_pass: true }),
            onProgress: (done, total, phase) => progressCalls.push([done, total, phase]),
        });

        // 1 extraction batch + 1 linking batch
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const linkPrompt = fetchMock.mock.calls.map(extractPrompt).find(p => p.includes('ENTRIES:'));
        expect(linkPrompt).toContain('- Victory Plaza   (also called: Times Square)');
        expect(linkPrompt).toContain('- Capital Punishment\n');

        const capital = result.chunks.find(c => c.name === 'Capital Punishment');
        // exactly one relationship applied, with the target canonicalized to the
        // record's real name (not the alias/lowercase form the triple used)
        expect(capital.relationships).toEqual([{ target: 'Victory Plaza', type: 'site of executions' }]);
        expect(result.chunks.find(c => c.name === 'Victory Plaza').relationships).toEqual([]);

        // each phase reports its own 1..totalBatches sequence with a phase tag —
        // a single-batch doc must never surface as "N/2 batches" in the UI
        expect(progressCalls).toEqual([[1, 1, 'extract'], [1, 1, 'link']]);

        vi.unstubAllGlobals();
    });

    it('a failed linking batch is a non-fatal warning and extraction results survive', async () => {
        let linkCall = 0;
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages[0].content;
            if (prompt.includes('ENTRIES:')) {
                linkCall++;
                return { ok: false, status: 500, statusText: 'boom', text: async () => 'server error' };
            }
            return mockChatCompletionResponse(extractionEntities);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000, reformat_enable_linking_pass: true }),
        });

        expect(linkCall).toBeGreaterThanOrEqual(1);
        expect(result.chunks).toHaveLength(2); // extraction output intact
        expect(result.warnings.some(w => /Linking pass/i.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Oversized-entity fallback (accept-time)
// ---------------------------------------------------------------------------

describe('reformatDocument — whole-document mode', () => {
    const DOC = [
        '# World',
        '',
        '## Settings',
        '- **Voice:** grim',
        '',
        '## Ironclad Agency',
        'Ironclad Agency is a hero agency based in New York City.',
        '',
        '## Bulwark',
        'Bulwark leads Ironclad Agency.',
    ].join('\n');
    const ENTRY = { entry_type: 'organization', name: 'Ironclad Agency', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Ironclad Agency is a hero agency based in New York City. Bulwark leads Ironclad Agency.' };

    /**
     * fetch mock that answers OpenRouter's model list with `models` (or a
     * failure when null) and every chat call with the next of `replies`
     * (the last one repeats). A reply is an entries array, a Response-like
     * object, or {entries, finish}.
     */
    function routedFetch(models, replies) {
        let i = 0;
        return vi.fn(async (url) => {
            if (String(url).includes('openrouter.ai/api/v1/models')) {
                return models ? { ok: true, status: 200, json: async () => ({ data: models }) } : { ok: false, status: 503, json: async () => ({}) };
            }
            const reply = replies[Math.min(i++, replies.length - 1)];
            if (Array.isArray(reply)) return mockChatCompletionResponse(reply);
            if (reply.entries) return mockChatCompletionResponse(reply.entries, reply.finish);
            return reply;
        });
    }
    const chatCalls = fetchMock => fetchMock.mock.calls.filter(c => !String(c[0]).includes('/models'));
    const wholeSettings = (model, overrides = {}) => baseSettings({ reformat_single_pass: true, reformat_model: model, ...overrides });

    it('sends the whole document in one call with the model\'s own output limit, ignoring batch size and Max Output Tokens', async () => {
        const fetchMock = routedFetch([{ id: 'test/whole-a', context_length: 1048576, top_provider: { max_completion_tokens: 65536 } }], [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const progress = [];
        const result = await reformatDocument({
            text: DOC, contentType: 'document', sourceName: 'World',
            settings: wholeSettings('test/whole-a', { reformat_batch_chars: 20, reformat_max_output_tokens: 2000 }),
            onProgress: (...args) => progress.push(args),
        });

        const calls = chatCalls(fetchMock);
        expect(calls).toHaveLength(1);
        const body = JSON.parse(calls[0][1].body);
        expect(body.max_tokens).toBe(65536);
        const prompt = body.messages.map(m => m.content).join('\n\n');
        expect(prompt).toContain('## Ironclad Agency');
        expect(prompt).toContain('## Bulwark');
        expect(prompt).not.toContain('**Voice:** grim');
        expect(result.mode).toBe('whole');
        expect(result.chunks.map(c => c.name)).toEqual(['Ironclad Agency']);
        expect(result.warnings.some(w => /Skipped author-note section\(s\): "Settings"/.test(w))).toBe(true);
        expect(progress).toEqual([[1, 2, 'whole']]);

        vi.unstubAllGlobals();
    });

    it('sends no max_tokens when the model\'s limits are unknown', async () => {
        const fetchMock = routedFetch(null, [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-unknown') });

        const body = JSON.parse(chatCalls(fetchMock)[0][1].body);
        expect('max_tokens' in body).toBe(false);
        expect(result.mode).toBe('whole');

        vi.unstubAllGlobals();
    });

    it('tries the whole document a second time when the first attempt fails', async () => {
        const fetchMock = routedFetch(null, [{ ok: false, status: 500, text: async () => 'upstream error' }, [ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const progress = [];
        const result = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-retry'), onProgress: (...a) => progress.push(a) });

        expect(chatCalls(fetchMock)).toHaveLength(2);
        expect(result.mode).toBe('whole');
        expect(result.chunks).toHaveLength(1);
        expect(progress).toEqual([[1, 2, 'whole'], [2, 2, 'whole']]);

        vi.unstubAllGlobals();
    });

    it('falls back to batches after two failed whole-document attempts', async () => {
        const fetchMock = routedFetch(null, ['not json at all', 'still not json', [ENTRY]].map(r => (typeof r === 'string'
            ? { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: r }, finish_reason: 'stop' }] }) }
            : r)));
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-fail', { reformat_batch_chars: 6000 }) });

        const prompts = chatCalls(fetchMock).map(extractPrompt);
        expect(prompts).toHaveLength(3);
        expect(result.mode).toBe('batched');
        expect(result.chunks).toHaveLength(1);
        expect(result.warnings.some(w => /Whole-document mode failed \(attempt 1: .*; attempt 2: .*\)/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });

    it('does not repeat a whole-document reply cut off by the output limit; goes straight to batches', async () => {
        const fetchMock = routedFetch(null, [{ entries: [ENTRY], finish: 'length' }, [ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-trunc', { reformat_batch_chars: 6000 }) });

        expect(chatCalls(fetchMock)).toHaveLength(2);
        expect(result.mode).toBe('batched');
        expect(result.warnings.some(w => /attempt 1: the response was cut off/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });

    it('skips the whole-document call when the entries could not fit the model\'s output limit', async () => {
        const fetchMock = routedFetch([{ id: 'test/whole-small', context_length: 1048576, top_provider: { max_completion_tokens: 10 } }], [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-small', { reformat_batch_chars: 6000 }) });

        const calls = chatCalls(fetchMock);
        expect(calls).toHaveLength(1);
        expect(JSON.parse(calls[0][1].body).max_tokens).toBe(16000); // the batched call keeps the setting
        expect(result.mode).toBe('batched');
        expect(result.warnings.some(w => /Whole-document mode skipped: .*10-token output limit/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });

    it('is off by default: no model lookup, the document goes out in batches', async () => {
        const fetchMock = routedFetch(null, [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        const { reformat_single_pass, ...settings } = wholeSettings('test/whole-default');
        const result = await reformatDocument({ text: DOC, contentType: 'document', settings });

        expect(reformat_single_pass).toBe(true);
        expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/models'))).toBe(false);
        expect(result.mode).toBe('batched');

        vi.unstubAllGlobals();
    });

    it('reserves output room for thinking when deciding whether the document fits', async () => {
        const models = [{ id: 'test/whole-think', context_length: 1048576, top_provider: { max_completion_tokens: 30000 } }];

        let fetchMock = routedFetch(models, [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);
        const medium = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-think', { reformat_reasoning_effort: 'medium' }) });
        expect(medium.mode).toBe('whole');

        fetchMock = routedFetch(models, [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);
        const high = await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-think', { reformat_reasoning_effort: 'high', reformat_batch_chars: 6000 }) });
        expect(high.mode).toBe('batched');
        expect(high.warnings.some(w => /including ~40,000 for thinking\) would exceed the model's 30,000-token output limit/.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });

    it('does not run the linking pass after a whole-document call', async () => {
        const fetchMock = routedFetch(null, [[ENTRY]]);
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: DOC, contentType: 'document', settings: wholeSettings('test/whole-link', { reformat_enable_linking_pass: true }) });

        expect(chatCalls(fetchMock).map(extractPrompt).some(p => p.includes('ENTRIES:'))).toBe(false);

        vi.unstubAllGlobals();
    });
});

describe('reformatDocument — reasoning effort', () => {
    const DOC = '# Topic\n\nOne short paragraph.';
    const ENTRY = { entry_type: 'concept', name: 'Topic', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'One short paragraph.' };
    const modelsFetch = (models) => vi.fn(async (url) => {
        if (String(url).includes('openrouter.ai/api/v1/models')) {
            return models ? { ok: true, status: 200, json: async () => ({ data: models }) } : { ok: false, status: 503, json: async () => ({}) };
        }
        return mockChatCompletionResponse([ENTRY]);
    });
    const chatBodies = fetchMock => fetchMock.mock.calls.filter(c => !String(c[0]).includes('/models')).map(c => JSON.parse(c[1].body));

    it('sends no reasoning_effort and keeps Max Output Tokens by default', async () => {
        const fetchMock = modelsFetch(null);
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: DOC, contentType: 'document', settings: baseSettings({ reformat_batch_chars: 6000 }) });

        const [body] = chatBodies(fetchMock);
        expect('reasoning_effort' in body).toBe(false);
        expect(body.max_tokens).toBe(16000);
        expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/models'))).toBe(false);

        vi.unstubAllGlobals();
    });

    it('sends the effort and gives each batch the model\'s own output limit', async () => {
        const fetchMock = modelsFetch([{ id: 'test/think-known', context_length: 1048576, top_provider: { max_completion_tokens: 65536 } }]);
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: DOC, contentType: 'document', settings: baseSettings({ reformat_model: 'test/think-known', reformat_reasoning_effort: 'medium', reformat_batch_chars: 6000 }) });

        const [body] = chatBodies(fetchMock);
        expect(body.reasoning_effort).toBe('medium');
        expect(body.max_tokens).toBe(65536);

        vi.unstubAllGlobals();
    });

    it('adds the thinking reserve to Max Output Tokens when the model\'s limit is unknown', async () => {
        const fetchMock = modelsFetch(null);
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: DOC, contentType: 'document', settings: baseSettings({ reformat_model: 'test/think-unknown', reformat_reasoning_effort: 'high', reformat_batch_chars: 6000 }) });

        const [body] = chatBodies(fetchMock);
        expect(body.reasoning_effort).toBe('high');
        expect(body.max_tokens).toBe(16000 + 40000);

        vi.unstubAllGlobals();
    });

    it('ignores an unknown effort value', async () => {
        const fetchMock = modelsFetch(null);
        vi.stubGlobal('fetch', fetchMock);

        await reformatDocument({ text: DOC, contentType: 'document', settings: baseSettings({ reformat_reasoning_effort: 'extreme', reformat_batch_chars: 6000 }) });

        const [body] = chatBodies(fetchMock);
        expect('reasoning_effort' in body).toBe(false);
        expect(body.max_tokens).toBe(16000);

        vi.unstubAllGlobals();
    });
});

describe('expandOversizedChunk', () => {
    it('returns the chunk unchanged when body is within the size ceiling', async () => {
        const chunk = { entry_type: 'character', name: 'Bulwark', body: 'Short body.' };
        const result = await expandOversizedChunk(chunk, 2000);
        expect(result).toEqual([chunk]);
    });

    it('splits an oversized body into multiple physical chunks sharing entity metadata', async () => {
        const longBody = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} with some padding text to grow the body.`).join('\n\n');
        const chunk = { entry_type: 'character', name: 'Bulwark', aliases: ['Eleanor Graves'], body: longBody };

        const result = await expandOversizedChunk(chunk, 200);

        expect(result.length).toBeGreaterThan(1);
        for (const [i, piece] of result.entries()) {
            expect(piece.name).toBe('Bulwark');
            expect(piece.entry_type).toBe('character');
            expect(piece.aliases).toEqual(['Eleanor Graves']);
            expect(piece.subChunkIndex).toBe(i);
            expect(piece.subChunkTotal).toBe(result.length);
            expect(piece.body.length).toBeLessThanOrEqual(longBody.length);
        }
    });
});

describe('reformatDocument — checkpoints, retry-after, selective retry & abort', () => {
    const MULTI_DOC = [
        '# Section One',
        'Alpha character is a veteran guardian of the northern wall with detailed history that pushes past the small batch threshold.',
        '',
        '# Section Two',
        'Beta character is a scholar from the southern spires with extensive lore notes that also push past the batch threshold.',
        '',
        '# Section Three',
        'Gamma character is an artisan in the central citadel whose inventions shaped the realm across three generations.',
    ].join('\n');

    it('emits per-batch checkpoints and resumes from resumeCheckpoint without re-running earlier batches', async () => {
        const checkpoints = [];
        let callIndex = 0;
        const fetchMock = vi.fn(async () => {
            callIndex++;
            return mockChatCompletionResponse([
                { entry_type: 'character', name: `Entity-${callIndex}`, aliases: [], affiliation: '', relationships: [], keywords: [], body: `Body ${callIndex}.` },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        // First run: abort right after batch 0 completes via onBatchCheckpoint
        const controller = new AbortController();
        const partial = await reformatDocument({
            text: MULTI_DOC,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 140 }),
            abortSignal: controller.signal,
            keepPartialOnAbort: true,
            onBatchCheckpoint: (cp) => {
                checkpoints.push(structuredClone(cp));
                if (cp.nextBatchIndex === 1) controller.abort();
            },
        });

        expect(partial.aborted).toBe(true);
        expect(partial.chunks).toHaveLength(1);
        expect(checkpoints).toHaveLength(1);
        expect(checkpoints[0].nextBatchIndex).toBe(1);
        expect(checkpoints[0].totalBatches).toBeGreaterThanOrEqual(3);

        const callsBeforeResume = fetchMock.mock.calls.length;
        expect(callsBeforeResume).toBe(1);

        // Resume from saved checkpoint: should only call the remaining batches
        const resumed = await reformatDocument({
            text: MULTI_DOC,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 140 }),
            resumeCheckpoint: checkpoints[0],
        });

        expect(resumed.aborted).toBe(false);
        expect(fetchMock.mock.calls.length - callsBeforeResume).toBe(checkpoints[0].totalBatches - 1);
        expect(resumed.chunks.length).toBe(checkpoints[0].totalBatches);

        vi.unstubAllGlobals();
    });

    it('retries only failedBatchIndices when onlyBatchIndices is passed', async () => {
        let batchCalls = 0;
        const fetchMock = vi.fn(async () => {
            batchCalls++;
            return mockChatCompletionResponse([
                { entry_type: 'character', name: `Recovered-${batchCalls}`, aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Recovered body.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const priorLedger = [
            { entry_type: 'character', name: 'Existing-0', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Already extracted.' },
        ];
        const result = await reformatDocument({
            text: MULTI_DOC,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 140 }),
            resumeCheckpoint: { nextBatchIndex: 3, ledger: priorLedger, failedBatchIndices: [1], warnings: [] },
            onlyBatchIndices: [1],
        });

        expect(batchCalls).toBe(1);
        expect(result.failedBatchIndices).toEqual([]);
        expect(result.chunks.map(c => c.name)).toContain('Existing-0');
        expect(result.chunks.map(c => c.name)).toContain('Recovered-1');

        vi.unstubAllGlobals();
    });

    it('respects HTTP 429 Retry-After header and recovers after backoff', async () => {
        let attempt = 0;
        const fetchMock = vi.fn(async () => {
            attempt++;
            if (attempt === 1) {
                return {
                    ok: false,
                    status: 429,
                    statusText: 'Too Many Requests',
                    headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0.02' : null) },
                    text: async () => 'rate limited',
                };
            }
            return mockChatCompletionResponse([
                { entry_type: 'concept', name: 'RateLimitTest', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Recovered after 429.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: '# RateLimitTest\n\nSome content.',
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 6000 }),
        });

        expect(attempt).toBe(2);
        expect(result.chunks).toHaveLength(1);
        expect(result.failedBatchIndices).toEqual([]);

        vi.unstubAllGlobals();
    });

    it('sends system + user messages on default prompt and folds alias-named new entries while preserving chronological extension order', async () => {
        const doc = [
            '# Part 1',
            'Bulwark (Eleanor Graves) is a veteran protector who guards the northern wall with her fortress armor.',
            '',
            '# Part 2',
            'Eleanor Graves later commanded the southern garrison and established three new outposts across the frontier ridge in great detail.',
        ].join('\n');

        let call = 0;
        const fetchMock = vi.fn(async () => {
            call++;
            if (call === 1) {
                return mockChatCompletionResponse([
                    {
                        entry_type: 'character',
                        name: 'Bulwark',
                        aliases: ['Eleanor Graves'],
                        affiliation: 'Ironclad Agency',
                        relationships: [],
                        keywords: ['Bulwark'],
                        body: 'First paragraph: Bulwark guards the northern wall.',
                    },
                ]);
            }
            return mockChatCompletionResponse([
                {
                    op: 'extend',
                    name: 'Bulwark',
                    body: 'Second paragraph: She later commanded the southern garrison and established three major fortified outposts across the entire frontier ridge during the winter campaign.',
                },
                {
                    // New entry emitted under alias "Eleanor Graves" — should fold into Bulwark immediately!
                    entry_type: 'character',
                    name: 'Eleanor Graves',
                    aliases: [],
                    affiliation: '',
                    relationships: [],
                    keywords: ['frontier'],
                    body: 'Third detail: Known for unwavering calm under fire.',
                },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: doc,
            contentType: 'document',
            settings: baseSettings({ reformat_batch_chars: 140 }),
        });

        // Verify system + user message split for prompt caching
        const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(firstBody.messages).toHaveLength(2);
        expect(firstBody.messages[0].role).toBe('system');
        expect(firstBody.messages[1].role).toBe('user');

        // Single merged entry with chronological paragraph order preserved (First before Second even though Second is much longer!)
        expect(result.chunks).toHaveLength(1);
        const bulwark = result.chunks[0];
        expect(bulwark.name).toBe('Bulwark');
        expect(bulwark.body.indexOf('First paragraph:')).toBeLessThan(bulwark.body.indexOf('Second paragraph:'));
        expect(bulwark.body).toContain('Known for unwavering calm under fire.');

        vi.unstubAllGlobals();
    });
});

// ---------------------------------------------------------------------------
// Pass 0: Canonical entry plan & Selective multi-batch polish pass
// ---------------------------------------------------------------------------

describe('reformatDocument — Pass 0 entry planning pass', () => {
    const LONG_DOC = [
        '# The Rescaled World',
        '',
        '## Foundation',
        '### Scale',
        'The whole planet, with the United States as the primary focus and the rest of the world covered in less depth.',
        '### Land',
        'Cumberland Reserve (NA-07) lies in former Kentucky and Tennessee and is known for a lenient Warden. ' + 'Detailed regional geography and reserve infrastructure. '.repeat(20),
        '',
        '## Articles',
        '### MIIRA',
        'MIIRA is an android singer built in the form of a young doe who released "Glass Meadow" in 2042. ' + 'Her music and Margin Concerts are renowned across eleven reserves. '.repeat(20),
    ].join('\n');

    it('runs Pass 0 by default on real-sized docs, injects PLANNED ENTRIES into batches, and persists the plan in checkpoints', async () => {
        const checkpoints = [];
        const progress = [];
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages.map(m => m.content).join('\n\n');
            if (prompt.includes('canonical entry list')) {
                return mockChatCompletionResponse({
                    entries: [
                        { name: 'Cumberland Reserve', entry_type: 'location', aliases: ['NA-07'], hidden: false, scope: 'Kentucky/Tennessee reserve with lenient Warden' },
                        { name: 'MIIRA', entry_type: 'character', aliases: ['Glass Meadow'], hidden: false, scope: 'Complete singer profile across all eras' },
                    ],
                    skip: ['Scale (global setting baseline)'],
                });
            }
            if (prompt.includes('MIIRA is an android singer')) {
                return mockChatCompletionResponse([
                    { entry_type: 'character', name: 'MIIRA', aliases: ['Glass Meadow'], affiliation: '', relationships: [], keywords: ['MIIRA'], body: 'MIIRA is an android singer in the form of a young doe who released "Glass Meadow" in 2042.' },
                ]);
            }
            return mockChatCompletionResponse([
                { entry_type: 'location', name: 'Cumberland Reserve', aliases: ['NA-07'], affiliation: '', relationships: [], keywords: ['Cumberland Reserve'], body: 'Cumberland Reserve (NA-07) lies in former Kentucky and Tennessee.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const settings = {
            summarize_provider: 'openrouter',
            summarize_model: 'test/mock-model',
            reformat_batch_chars: 1800,
            reformat_concurrency: 1,
            reformat_timeout_ms: 5000,
            reformat_retry_base_delay_ms: 5,
            reformat_single_pass: false,
            reformat_enable_polish_pass: false,
            // planning pass left undefined → enabled by default!
        };

        const result = await reformatDocument({
            text: LONG_DOC,
            contentType: 'document',
            sourceName: 'the_rescaled_world.md',
            settings,
            onProgress: (done, total, phase) => progress.push([done, total, phase]),
            onBatchCheckpoint: (cp) => checkpoints.push(structuredClone(cp)),
        });

        // 1 planning call + 2 extraction batches
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(progress[0]).toEqual([0, 1, 'plan']);
        expect(progress[1]).toEqual([1, 1, 'plan']);

        const batch0Prompt = extractPrompt(fetchMock.mock.calls[1]);
        const batch1Prompt = extractPrompt(fetchMock.mock.calls[2]);
        expect(batch0Prompt).toContain('PLANNED ENTRIES:');
        expect(batch0Prompt).toContain('- MIIRA [character] (aliases: Glass Meadow)');
        expect(batch0Prompt).toContain('Scale (global setting baseline)');
        expect(batch1Prompt).toContain('PLANNED ENTRIES:');

        // Checkpoints persist entryPlanText so resuming reuses the plan without another Pass 0 call
        expect(checkpoints[0].entryPlanText).toContain('PLANNED ENTRIES:');
        expect(result.chunks.map(c => c.name)).toEqual(['Cumberland Reserve', 'MIIRA']);

        // Resuming from batch 1 must NOT re-run Pass 0
        const callsBeforeResume = fetchMock.mock.calls.length;
        await reformatDocument({
            text: LONG_DOC,
            contentType: 'document',
            sourceName: 'the_rescaled_world.md',
            settings,
            resumeCheckpoint: checkpoints[0],
        });
        expect(fetchMock.mock.calls.length - callsBeforeResume).toBe(1);
        expect(extractPrompt(fetchMock.mock.calls[callsBeforeResume])).toContain('PLANNED ENTRIES:');

        vi.unstubAllGlobals();
    });

    it('skips Pass 0 on short snippets (< 1500 chars) and falls back cleanly when Pass 0 fails', async () => {
        const shortFetch = vi.fn(async () => mockChatCompletionResponse([
            { entry_type: 'concept', name: 'Short', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'Short lore.' },
        ]));
        vi.stubGlobal('fetch', shortFetch);

        await reformatDocument({
            text: '# Short\n\nJust one small paragraph.',
            contentType: 'document',
            settings: {
                summarize_provider: 'openrouter',
                summarize_model: 'test/mock-model',
                reformat_batch_chars: 10000,
                reformat_retry_base_delay_ms: 1,
                reformat_enable_polish_pass: false,
            },
        });
        expect(shortFetch).toHaveBeenCalledTimes(1); // no Pass 0 call

        // Now simulate Pass 0 returning HTTP 500 on a long doc — extraction still succeeds
        const failingPlanFetch = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages.map(m => m.content).join('\n\n');
            if (prompt.includes('canonical entry list')) {
                return { ok: false, status: 500, statusText: 'Error', text: async () => 'planner down' };
            }
            return mockChatCompletionResponse([
                { entry_type: 'character', name: 'MIIRA', aliases: [], affiliation: '', relationships: [], keywords: [], body: 'MIIRA is an android singer.' },
            ]);
        });
        vi.stubGlobal('fetch', failingPlanFetch);

        const res = await reformatDocument({
            text: LONG_DOC,
            contentType: 'document',
            settings: {
                summarize_provider: 'openrouter',
                summarize_model: 'test/mock-model',
                reformat_batch_chars: 10000,
                reformat_retry_base_delay_ms: 1,
                reformat_enable_polish_pass: false,
            },
        });
        expect(res.chunks).toHaveLength(1);
        expect(res.warnings.some(w => /Entry planning pass skipped/i.test(w))).toBe(true);

        vi.unstubAllGlobals();
    });
});

describe('reformatDocument — selective multi-batch polish pass', () => {
    const TWO_BATCH_DOC = [
        '# Overview',
        'Lumina governs the android network and ordered the Rescaling in 2050. MIIRA is an android doe singer who released Field Recordings in 2054. ' + 'Padding text to split cleanly into two batches. '.repeat(6),
        '',
        '# Deep Dive',
        'Lumina speaks only by voice on the weekly Bulletin. In 2050 she stated: "The record of mammalian life is incomplete without its earlier form." ' + 'More detailed historical text for the second batch. '.repeat(6),
    ].join('\n');

    it('polishes ONLY entries assembled across 2+ batches, leaves single-batch entries untouched, and strips _sourceBatches', async () => {
        const polishTargets = [];
        const progress = [];
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages.map(m => m.content).join('\n\n');
            if (prompt.includes('You are polishing a single AI roleplay lorebook entry')) {
                const match = prompt.match(/ENTRY: ([^\n(]+)/);
                if (match) polishTargets.push(match[1].trim());
                return mockChatCompletionResponse({
                    body: 'Lumina governs the android network and speaks only by voice on the weekly Bulletin. In 2050 she ordered the Rescaling, stating: "The record of mammalian life is incomplete without its earlier form."',
                    relationships: [
                        { target: 'The Bulletin', type: 'broadcasts through' },
                        { target: 'Lumina', type: 'self-link dropped' },
                    ],
                });
            }
            if (prompt.includes('ENTRIES WRITTEN SO FAR')) {
                return mockChatCompletionResponse([
                    {
                        op: 'extend',
                        name: 'Lumina',
                        body: 'Lumina speaks only by voice on the weekly Bulletin. In 2050 she stated: "The record of mammalian life is incomplete without its earlier form."',
                    },
                ]);
            }
            return mockChatCompletionResponse([
                { entry_type: 'character', name: 'Lumina', aliases: [], affiliation: '', relationships: [], keywords: ['Lumina'], body: 'Lumina governs the android network and ordered the Rescaling in 2050.' },
                { entry_type: 'character', name: 'MIIRA', aliases: [], affiliation: '', relationships: [], keywords: ['MIIRA'], body: 'MIIRA is an android doe singer who released Field Recordings in 2054.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: TWO_BATCH_DOC,
            contentType: 'document',
            settings: baseSettings({
                reformat_batch_chars: 420,
                reformat_enable_polish_pass: true,
                reformat_enable_repair_pass: false,
            }),
            onProgress: (done, total, phase) => progress.push([done, total, phase]),
        });

        // Only Lumina was touched in 2 batches; MIIRA was single-batch so NOT polished!
        expect(polishTargets).toEqual(['Lumina']);
        expect(progress.some(([d, t, p]) => p === 'polish' && d === 1 && t === 1)).toBe(true);

        const lumina = result.chunks.find(c => c.name === 'Lumina');
        expect(lumina.body).toContain('speaks only by voice on the weekly Bulletin');
        expect(lumina.body).toContain('"The record of mammalian life is incomplete without its earlier form."');
        expect(lumina.relationships).toEqual([{ target: 'The Bulletin', type: 'broadcasts through' }]);

        // Internal provenance field must never leak onto returned chunks
        for (const chunk of result.chunks) {
            expect(chunk).not.toHaveProperty('_sourceBatches');
        }

        vi.unstubAllGlobals();
    });

    it('keeps the original assembled body if the polish pass drops a verbatim quotation', async () => {
        const fetchMock = vi.fn(async (url, opts) => {
            const prompt = JSON.parse(opts.body).messages.map(m => m.content).join('\n\n');
            if (prompt.includes('You are polishing a single AI roleplay lorebook entry')) {
                // Bad polish: paraphrases away the verbatim quote!
                return mockChatCompletionResponse({
                    body: 'Lumina governs the android network, ordered the Rescaling in 2050, and speaks only by voice on the weekly Bulletin to preserve mammals.',
                    relationships: [],
                });
            }
            if (prompt.includes('ENTRIES WRITTEN SO FAR')) {
                return mockChatCompletionResponse([
                    {
                        op: 'extend',
                        name: 'Lumina',
                        body: 'In 2050 she stated: "The record of mammalian life is incomplete without its earlier form."',
                    },
                ]);
            }
            return mockChatCompletionResponse([
                { entry_type: 'character', name: 'Lumina', aliases: [], affiliation: '', relationships: [], keywords: ['Lumina'], body: 'Lumina governs the android network and ordered the Rescaling in 2050.' },
            ]);
        });
        vi.stubGlobal('fetch', fetchMock);

        const result = await reformatDocument({
            text: TWO_BATCH_DOC,
            contentType: 'document',
            settings: baseSettings({
                reformat_batch_chars: 420,
                reformat_enable_polish_pass: true,
                reformat_enable_repair_pass: false,
            }),
        });

        const lumina = result.chunks.find(c => c.name === 'Lumina');
        // Original verbatim quote survived because validateConsolidatedEntry rejected the paraphrase
        expect(lumina.body).toContain('"The record of mammalian life is incomplete without its earlier form."');

        vi.unstubAllGlobals();
    });
});

