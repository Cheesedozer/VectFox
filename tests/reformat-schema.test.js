/**
 * Unit tests for core/reformat-schema.js
 *
 * Covers the Auto-Reformat validator, stored-text builder, grounding and
 * coverage guardrails, and prompt builders. Pure module, no ST globals.
 */

import { describe, it, expect } from 'vitest';
import {
    REFORMAT_ENTRY_TYPES,
    HIDDEN_TRUTH_TAG,
    MAX_LEDGER_CHARS,
    MAX_SKELETON_CHARS,
    MAX_ENTRY_PLAN_CHARS,
    validateReformattedChunk,
    computeNameVerification,
    computeKeywordVerification,
    validateReformatExtension,
    buildReformatPrompt,
    buildReformatMessages,
    buildLedgerText,
    buildDocumentSkeleton,
    buildEntryPlanMessages,
    validateEntryPlan,
    formatEntryPlanForPrompt,
    buildConsolidationMessages,
    validateConsolidatedEntry,
    buildStoredText,
    buildLinkingPrompt,
    computeBatchCoverage,
} from '../core/reformat-schema.js';

describe('validateReformattedChunk', () => {
    it('accepts a well-formed record and normalizes array fields', () => {
        const { ok, errors, chunk } = validateReformattedChunk({
            entry_type: 'character',
            name: '  Bulwark  ',
            aliases: ['Eleanor Graves', 'Eleanor Graves', '  ', 'bulwark'],
            affiliation: 'Ironclad Agency',
            relationships: [],
            keywords: ['Ironclad', 'Fortress', 'fortress'],
            hidden: false,
            body: 'Bulwark is the lead hero of Ironclad Agency.',
        });

        expect(ok).toBe(true);
        expect(errors).toEqual([]);
        expect(chunk).toEqual({
            entry_type: 'character',
            name: 'Bulwark',
            aliases: ['Eleanor Graves'], // deduped, trimmed, empties and the name itself dropped
            affiliation: 'Ironclad Agency',
            relationships: [],
            keywords: ['Ironclad', 'Fortress'],
            hidden: false,
            body: 'Bulwark is the lead hero of Ironclad Agency.',
        });
    });

    it('drops fields that are no longer part of the schema (traits)', () => {
        const { chunk } = validateReformattedChunk({ entry_type: 'concept', name: 'X', body: 'Y', traits: ['old'] });
        expect(chunk).not.toHaveProperty('traits');
    });

    it('accepts legacy {text, importance} keywords as plain strings without a coercion note', () => {
        const { chunk, errors } = validateReformattedChunk({
            entry_type: 'concept', name: 'X', body: 'Y',
            keywords: [{ text: 'legacy term', importance: 9 }, 'plain'],
        });
        expect(chunk.keywords).toEqual(['legacy term', 'plain']);
        expect(errors).toEqual([]);
    });

    it('reads hidden as a boolean, accepting the string "true"', () => {
        const base = { entry_type: 'concept', name: 'X', body: 'Y' };
        expect(validateReformattedChunk({ ...base, hidden: true }).chunk.hidden).toBe(true);
        expect(validateReformattedChunk({ ...base, hidden: 'true' }).chunk.hidden).toBe(true);
        expect(validateReformattedChunk({ ...base, hidden: 'no' }).chunk.hidden).toBe(false);
        expect(validateReformattedChunk(base).chunk.hidden).toBe(false);
    });

    it('rejects a non-object input', () => {
        const { ok, errors } = validateReformattedChunk('not an object');
        expect(ok).toBe(false);
        expect(errors[0]).toMatch(/not an object/);
    });

    it('rejects a record with no name', () => {
        const { ok, errors } = validateReformattedChunk({ entry_type: 'concept', body: 'Some lore.' });
        expect(ok).toBe(false);
        expect(errors).toEqual(['name is empty or missing']);
    });

    it('rejects a record with no body', () => {
        const { ok, errors } = validateReformattedChunk({ entry_type: 'concept', name: 'Spark Classification' });
        expect(ok).toBe(false);
        expect(errors).toEqual(['body is empty or missing']);
    });

    it('coerces an unknown entry_type to "other" and reports it', () => {
        const { ok, errors, chunk } = validateReformattedChunk({
            entry_type: 'villain_org', // not in vocabulary
            name: 'The Daughters of the Awakening',
            body: 'A female supremacist paramilitary organization.',
        });

        expect(ok).toBe(true);
        expect(chunk.entry_type).toBe('other');
        expect(errors.some(e => /not in vocabulary/.test(e))).toBe(true);
    });

    it('every declared entry_type round-trips without coercion', () => {
        for (const entry_type of REFORMAT_ENTRY_TYPES) {
            const { ok, errors, chunk } = validateReformattedChunk({ entry_type, name: 'X', body: 'Y' });
            expect(ok).toBe(true);
            expect(chunk.entry_type).toBe(entry_type);
            expect(errors).toEqual([]);
        }
    });

    it('defaults optional fields when missing', () => {
        const { chunk } = validateReformattedChunk({ entry_type: 'concept', name: 'X', body: 'Y' });
        expect(chunk.affiliation).toBe('');
        expect(chunk.aliases).toEqual([]);
        expect(chunk.relationships).toEqual([]);
        expect(chunk.keywords).toEqual([]);
        expect(chunk.hidden).toBe(false);
    });

    it('accepts canonical {target, type} relationships without warnings and never produces "[object Object]"', () => {
        const { ok, errors, chunk } = validateReformattedChunk({
            entry_type: 'organization',
            name: 'Empire of the Rising Sun',
            body: 'A militant feline aristocracy allied with the Reich.',
            relationships: [{ target: 'The Reich', type: 'alliance' }],
        });

        expect(ok).toBe(true);
        expect(chunk.relationships).toEqual([{ target: 'The Reich', type: 'alliance' }]);
        expect(JSON.stringify(chunk.relationships)).not.toContain('[object Object]');
        expect(errors).toEqual([]);
    });

    it('coerces a legacy plain-string relationship to {target, type:""} and reports the reshaping', () => {
        const { chunk, errors } = validateReformattedChunk({
            entry_type: 'organization',
            name: 'Waffen-SS',
            body: 'Y',
            relationships: ['Schutzstaffel (parent organization)'],
        });

        // Parentheticals are deliberately NOT parsed out of strings — parens
        // legitimately appear in entity names.
        expect(chunk.relationships).toEqual([{ target: 'Schutzstaffel (parent organization)', type: '' }]);
        expect(errors.some(e => /relationships.*reshaping/.test(e))).toBe(true);
    });

    it('accepts alternate object keys (name/relation) for relationships and reports the reshaping', () => {
        const { chunk, errors } = validateReformattedChunk({
            entry_type: 'organization',
            name: 'X',
            body: 'Y',
            relationships: [{ name: 'Reich', relation: 'ally' }],
        });

        expect(chunk.relationships).toEqual([{ target: 'Reich', type: 'ally' }]);
        expect(errors.some(e => /relationships.*reshaping/.test(e))).toBe(true);
    });

    it('dedupes relationships by case-insensitive target+type and drops items with no resolvable target', () => {
        const { chunk, errors } = validateReformattedChunk({
            entry_type: 'organization',
            name: 'X',
            body: 'Y',
            relationships: [
                { target: 'Reich', type: 'ally' },
                { target: 'reich', type: 'ALLY' },
                { unrecognizedKey: 'value' },
            ],
        });

        expect(chunk.relationships).toEqual([{ target: 'Reich', type: 'ally' }]);
        expect(errors.some(e => /relationships.*no resolvable target/.test(e))).toBe(true);
    });

    it('applies the object-coercion safety net to aliases and keywords', () => {
        const { chunk, errors } = validateReformattedChunk({
            entry_type: 'character',
            name: 'X',
            body: 'Y',
            aliases: [{ name: 'The Masked One' }],
            keywords: [{ description: 'Superhuman strength' }],
        });

        expect(chunk.aliases).toEqual(['The Masked One']);
        expect(chunk.keywords).toEqual(['Superhuman strength']);
        expect(errors.some(e => /aliases.*object/.test(e))).toBe(true);
        expect(errors.some(e => /keywords.*object/.test(e))).toBe(true);
    });
});

describe('computeNameVerification', () => {
    const source = 'Bulwark (Eleanor Graves) leads Ironclad Agency. Her Spark is called Fortress.';

    it('grounds a name that appears verbatim in the source', () => {
        const [result] = computeNameVerification([{ name: 'Bulwark', aliases: [] }], source);
        expect(result.nameGrounded).toBe(true);
        expect(result.ungroundedAliases).toEqual([]);
    });

    it('grounds a name regardless of case/punctuation differences', () => {
        const [result] = computeNameVerification([{ name: 'ELEANOR, GRAVES' }], source);
        expect(result.nameGrounded).toBe(true);
    });

    it('flags a name that does not appear anywhere in the source', () => {
        const [result] = computeNameVerification([{ name: 'Solaris', aliases: [] }], source);
        expect(result.nameGrounded).toBe(false);
    });

    it('flags only the ungrounded aliases, not the grounded ones', () => {
        const [result] = computeNameVerification(
            [{ name: 'Bulwark', aliases: ['Eleanor Graves', 'Steel Maiden'] }],
            source,
        );
        expect(result.nameGrounded).toBe(true);
        expect(result.ungroundedAliases).toEqual(['Steel Maiden']);
    });

    it('treats every chunk as grounded when sourceText is empty (nothing to check against)', () => {
        const result = computeNameVerification([{ name: 'Anyone' }], '');
        expect(result).toEqual([{ nameGrounded: true, ungroundedAliases: [] }]);
    });

    it('returns an empty array for non-array input', () => {
        expect(computeNameVerification(null, source)).toEqual([]);
    });

    it('grounds a compound sub-entry name when each component is grounded', () => {
        const subSource = '# Male Sympathizers\n\n## Demographic Composition\n\nSympathizers draw from specific segments.';
        const [result] = computeNameVerification(
            [{ name: 'Male Sympathizers: Demographic Composition', aliases: [] }],
            subSource,
        );
        expect(result.nameGrounded).toBe(true);
    });

    it('flags a compound name when one component is ungrounded', () => {
        const subSource = '# Male Sympathizers\n\nSome text with no such subsection.';
        const [result] = computeNameVerification(
            [{ name: 'Male Sympathizers: Demographic Composition', aliases: [] }],
            subSource,
        );
        expect(result.nameGrounded).toBe(false);
    });

    it('does not split intra-name hyphens as compound separators', () => {
        const [result] = computeNameVerification(
            [{ name: 'Jean-Luc', aliases: [] }],
            'Captain Jean-Luc commands the vessel.',
        );
        expect(result.nameGrounded).toBe(true);
    });
});

describe('computeKeywordVerification', () => {
    const source = 'Bulwark (Eleanor Graves) leads Ironclad Agency. Her Spark is called Fortress.';

    it('grounds a keyword that appears verbatim in the source', () => {
        const [result] = computeKeywordVerification([{ keywords: [{ text: 'Fortress', importance: 9 }] }], source);
        expect(result.ungroundedKeywords).toEqual([]);
    });

    it('flags a keyword that does not appear anywhere in the source', () => {
        const [result] = computeKeywordVerification(
            [{ keywords: [{ text: 'betrayal', importance: 6 }] }],
            source,
        );
        expect(result.ungroundedKeywords).toEqual(['betrayal']);
    });

    it('flags only the ungrounded keywords, not the grounded ones', () => {
        const [result] = computeKeywordVerification(
            [{ keywords: [{ text: 'Fortress', importance: 9 }, { text: 'betrayal', importance: 3 }] }],
            source,
        );
        expect(result.ungroundedKeywords).toEqual(['betrayal']);
    });

    it('accepts legacy plain-string keywords', () => {
        const [result] = computeKeywordVerification([{ keywords: ['Fortress', 'betrayal'] }], source);
        expect(result.ungroundedKeywords).toEqual(['betrayal']);
    });

    it('treats every chunk as grounded when sourceText is empty (nothing to check against)', () => {
        const result = computeKeywordVerification([{ keywords: [{ text: 'anything', importance: 5 }] }], '');
        expect(result).toEqual([{ ungroundedKeywords: [] }]);
    });

    it('returns an empty array for non-array input', () => {
        expect(computeKeywordVerification(null, source)).toEqual([]);
    });

    it('uses a softer default threshold than computeNameVerification', () => {
        // "Iron Agency" is a near-miss for "Ironclad Agency" in the source
        // (similarity ~0.73) — grounded under the keyword threshold (0.7)
        // but not under the stricter name threshold (0.8), demonstrating
        // keywords get more slack than names/aliases.
        const keyword = 'Iron Agency';
        const [keywordResult] = computeKeywordVerification([{ keywords: [{ text: keyword, importance: 5 }] }], source);
        const [nameResult] = computeNameVerification([{ name: keyword, aliases: [] }], source);

        expect(keywordResult.ungroundedKeywords).toEqual([]);
        expect(nameResult.nameGrounded).toBe(false);
    });
});

describe('buildReformatPrompt', () => {
    it('substitutes {{text}} into the default template and leaves no placeholders', () => {
        const prompt = buildReformatPrompt('SOME SOURCE TEXT HERE');
        expect(prompt).toContain('SOME SOURCE TEXT HERE');
        expect(prompt).toContain('entry_type');
        expect(prompt).not.toMatch(/\{\{(text|notes|continuationNote)\}\}/);
    });

    it('has no notes when there is no context to give', () => {
        expect(buildReformatPrompt('body text')).not.toContain('NOTE:');
    });

    it('tells the model where the batch sits in the document', () => {
        const prompt = buildReformatPrompt('x', { headingPath: 'The Settlement › Foundation › Daily life' });
        expect(prompt).toContain('comes from this place in the document: The Settlement › Foundation › Daily life');
    });

    it('adds transcript handling only for YouTube content', () => {
        expect(buildReformatPrompt('x', { contentType: 'youtube' })).toMatch(/NOTE: This TEXT is a video transcript/);
        expect(buildReformatPrompt('x', { contentType: 'document' })).not.toMatch(/NOTE: This TEXT is a video transcript/);
    });

    it('injects a continuation note for a batch that continues an oversized section', () => {
        const prompt = buildReformatPrompt('more text', {
            batchContext: { sectionTitle: 'Notable US Hero Agencies' },
        });
        expect(prompt).toMatch(/continues section "Notable US Hero Agencies"/);
    });

    it('puts the ledger and the extend instructions in front of the text', () => {
        const prompt = buildReformatPrompt('more text', {
            ledgerText: '- Bulwark [character]\nBulwark is the lead hero.',
        });
        expect(prompt).toContain('ENTRIES WRITTEN SO FAR:\n- Bulwark [character]\nBulwark is the lead hero.');
        expect(prompt).toContain('{"op": "extend"');
        expect(prompt.indexOf('ENTRIES WRITTEN SO FAR')).toBeLessThan(prompt.lastIndexOf('TEXT:\nmore text'));
    });

    it("tells a model that sees names only to write the text in full", () => {
        const full = buildReformatPrompt('more text', { ledgerText: '- Bulwark [character]\nBulwark leads.' });
        const names = buildReformatPrompt('more text', { ledgerText: '- Bulwark [character]', ledgerDetail: 'names' });
        expect(full).toContain('Never repeat a fact that an existing entry already states');
        expect(names).not.toContain('Never repeat a fact');
        expect(names).toContain('You cannot see what the existing entries already say');
        expect(names).toContain('{"op": "extend"');
    });

    it('has no ledger note for the first batch', () => {
        const prompt = buildReformatPrompt('first text', { headingPath: 'Doc' });
        expect(prompt).not.toContain('ENTRIES WRITTEN SO FAR');
        expect(prompt).not.toContain('"op"');
    });

    it('uses a customPrompt override instead of the default template', () => {
        const prompt = buildReformatPrompt('MY TEXT', { customPrompt: 'Custom instructions.\n\n{{text}}' });
        expect(prompt).toBe('Custom instructions.\n\nMY TEXT');
    });

    it('fills the legacy {{continuationNote}} slot of older custom prompts', () => {
        const prompt = buildReformatPrompt('MY TEXT', {
            customPrompt: 'Custom.\n{{continuationNote}}TEXT: {{text}}',
            headingPath: 'Doc › Part',
        });
        expect(prompt).toMatch(/^Custom\.\nNOTE: This TEXT comes from/);
        expect(prompt).toContain('TEXT: MY TEXT');
    });

    it('appends the text when a custom prompt has no {{text}} slot', () => {
        const prompt = buildReformatPrompt('MY TEXT', { customPrompt: 'Extract entries as JSON.' });
        expect(prompt).toBe('Extract entries as JSON.\n\nTEXT:\nMY TEXT');
    });

    it('puts notes in front of the text when a custom prompt has no notes slot', () => {
        const prompt = buildReformatPrompt('MY TEXT', { customPrompt: 'Go:\n{{text}}', contentType: 'youtube' });
        expect(prompt).toMatch(/^Go:\nNOTE: This TEXT is a video transcript[\s\S]*\n\nMY TEXT$/);
    });

    it('keeps the fact contract and asks for synthesis, global-baseline skipping, attribution, quotations and hidden entries', () => {
        const prompt = buildReformatPrompt('x');
        expect(prompt).toMatch(/Keep every concrete in-world fact/);
        expect(prompt).toMatch(/quotations word for word/);
        expect(prompt).toMatch(/Keep attribution/);
        expect(prompt).toMatch(/"hidden": true/);
        expect(prompt).toMatch(/Skip sections written for the author/);
        expect(prompt).toMatch(/Skip global setting baselines/);
        expect(prompt).toMatch(/One rich, cohesive entry per subject/);
    });

    it('includes the Pass 0 entry plan in front of the ledger and text when provided', () => {
        const prompt = buildReformatPrompt('batch text', {
            entryPlanText: 'PLANNED ENTRIES:\n- MIIRA [character] — complete singer profile',
            ledgerText: '- Lumina [character]\nLumina governs the network.',
        });
        expect(prompt).toContain('PLANNED ENTRIES:\n- MIIRA [character]');
        expect(prompt.indexOf('PLANNED ENTRIES:')).toBeLessThan(prompt.indexOf('ENTRIES WRITTEN SO FAR:'));
        expect(prompt.indexOf('ENTRIES WRITTEN SO FAR:')).toBeLessThan(prompt.lastIndexOf('TEXT:\nbatch text'));
    });

    it('no longer asks for traits, importance scores or "subtopic of" links', () => {
        const prompt = buildReformatPrompt('x');
        expect(prompt).not.toMatch(/traits/);
        expect(prompt).not.toMatch(/importance/);
        expect(prompt).not.toMatch(/subtopic of/);
    });
});

describe('buildStoredText', () => {
    const record = {
        entry_type: 'character',
        name: 'Bulwark',
        affiliation: 'Ironclad Agency',
        relationships: [{ target: 'Solaris', type: 'is the mentor of' }, { target: 'Ember Corps', type: '' }, 'Legacy Target'],
        hidden: false,
        body: 'Bulwark turns her skin to metal.',
    };

    it('heads the text with the name and type and writes relationships as sentences', () => {
        expect(buildStoredText(record)).toBe([
            'Bulwark (character)',
            'Bulwark turns her skin to metal.',
            'Bulwark belongs to Ironclad Agency. Bulwark is the mentor of Solaris. Bulwark is connected to Ember Corps. Bulwark is connected to Legacy Target.',
        ].join('\n'));
    });

    it('does not restate the parent of a "<Parent>: <Part>" entry', () => {
        const text = buildStoredText({
            entry_type: 'concept', name: 'Bulwark: Hidden truth', hidden: true, body: 'Her form is killing her.',
            relationships: [{ target: 'Bulwark', type: 'is part of' }, { target: 'Fortress', type: 'concerns' }],
        });
        expect(text).not.toContain('is part of');
        expect(text).toContain('Bulwark: Hidden truth concerns Fortress.');
    });

    it('tags hidden entries', () => {
        const text = buildStoredText({ ...record, hidden: true, affiliation: '', relationships: [] });
        expect(text).toBe(`Bulwark (character)\n${HIDDEN_TRUTH_TAG}\nBulwark turns her skin to metal.`);
    });

    it('numbers the parts of a split entry and states relationships on the first part only', () => {
        const first = buildStoredText(record, { part: 0, total: 3 });
        const second = buildStoredText({ ...record, body: 'More.' }, { part: 1, total: 3 });
        expect(first.split('\n')[0]).toBe('Bulwark (character), part 1 of 3');
        expect(first).toContain('is the mentor of Solaris');
        expect(second).toBe('Bulwark (character), part 2 of 3\nMore.');
    });
});

describe('buildLinkingPrompt', () => {
    const catalog = [
        { name: 'Victory Plaza', entry_type: 'location', aliases: ['Times Square'] },
        { name: 'Capital Punishment in the Reich', entry_type: 'concept', aliases: [] },
    ];

    it('lists every entry by name only, with aliases set apart', () => {
        const prompt = buildLinkingPrompt('Some section text.', catalog);
        expect(prompt).toContain('- Victory Plaza   (also called: Times Square)');
        expect(prompt).toContain('- Capital Punishment in the Reich\n');
        expect(prompt).not.toMatch(/\[(location|concept)\]/);
    });

    it('embeds the batch text and asks for one-direction {source, target, type} links', () => {
        const prompt = buildLinkingPrompt('Executions are held in Victory Plaza.', catalog);
        expect(prompt).toContain('Executions are held in Victory Plaza.');
        expect(prompt).toMatch(/"source":.*"target":.*"type":/s);
        expect(prompt).toMatch(/Give each connection once/);
    });

    it('handles an empty catalog without crashing', () => {
        const prompt = buildLinkingPrompt('Text.', []);
        expect(typeof prompt).toBe('string');
        expect(prompt).toContain('Text.');
    });
});

// ---------------------------------------------------------------------------
// Coverage check (under-extraction guardrail)
// ---------------------------------------------------------------------------

describe('grounding of "<Subject>: Hidden truth" names', () => {
    it('checks only the subject, since the suffix comes from the prompt', () => {
        const source = 'Bulwark leads the agency. Her metal form is slowly killing her.';
        const [grounded] = computeNameVerification([{ name: 'Bulwark: Hidden truth', aliases: [] }], source);
        expect(grounded.nameGrounded).toBe(true);
        const [invented] = computeNameVerification([{ name: 'Zarkon: Hidden truth', aliases: [] }], source);
        expect(invented.nameGrounded).toBe(false);
    });
});

describe('computeBatchCoverage', () => {
    it('ignores "See also" / "Related" lines that only point at other articles', () => {
        const text = '## Pythia\n\n*See also:* The Male Wellness Network; Developmental Arrest Theory; Gender Authentication Registry System.\n\nRelated: Federal Commission on the War Record, Daughters of the Victory, Office of Exceptional Talent';
        expect(computeBatchCoverage(text, [], 0.5)).toEqual([]);
    });

    // Mirrors the observed real-world failure: a 4-subsection organization
    // profile where the model's output covered only the first subsection.
    const batchText = [
        '# Male Sympathizers in the Matriarchal Society',
        '',
        '## Definition and Organizational Structure',
        '',
        'Male Sympathizers are a decentralized network of female citizens advocating equality for males. They communicate through encrypted messaging and library book marginalia.',
        '',
        '## Societal Treatment and Legal Consequences',
        '',
        'Visible sympathizers face charges from "promoting gender disorder" (misdemeanor) to "seditious conspiracy" (felony, 5–20 years). The state diagnoses sympathizers with invented conditions such as "reverse gender identity disorder".',
        '',
        '## Social Stigmatization and Pejorative Terms',
        '',
        'The linguistic arsenal includes "male-lover", "gender traitor", "softhead", and youth slang like "moid-simp" and "equality-pilled".',
    ].join('\n');

    const definitionEntry = {
        entry_type: 'organization',
        name: 'Male Sympathizers',
        aliases: [],
        traits: ['decentralized female network'],
        keywords: [{ text: 'sympathizers', importance: 8 }],
        body: 'Male Sympathizers are a decentralized network of female citizens advocating equality for males. They communicate through encrypted messaging and library book marginalia.',
    };

    it('flags sections whose facts did not land in any entry, listing the missing facts', () => {
        const flagged = computeBatchCoverage(batchText, [definitionEntry], 0.5);

        const titles = flagged.map(s => s.title);
        expect(titles).toContain('Societal Treatment and Legal Consequences');
        expect(titles).toContain('Social Stigmatization and Pejorative Terms');
        expect(titles).not.toContain('Definition and Organizational Structure');

        const stigma = flagged.find(s => s.title === 'Social Stigmatization and Pejorative Terms');
        expect(stigma.missingFacts).toContain('male-lover');
        expect(stigma.missingFacts).toContain('gender traitor');
        expect(stigma.coverage).toBeLessThan(0.5);
    });

    it('returns no flags when every section\'s facts are covered', () => {
        const fullEntries = [
            definitionEntry,
            {
                entry_type: 'concept',
                name: 'Male Sympathizers: Societal Treatment and Legal Consequences',
                aliases: [], traits: [], keywords: [],
                body: 'Visible sympathizers face charges from "promoting gender disorder" (a misdemeanor) to "seditious conspiracy" (a felony carrying 5–20 years). The state diagnoses sympathizers with invented conditions such as "reverse gender identity disorder".',
            },
            {
                entry_type: 'concept',
                name: 'Male Sympathizers: Social Stigmatization and Pejorative Terms',
                aliases: [], traits: [], keywords: [],
                body: 'The linguistic arsenal against sympathizers includes "male-lover", "gender traitor", "softhead", and youth slang like "moid-simp" and "equality-pilled".',
            },
        ];
        expect(computeBatchCoverage(batchText, fullEntries, 0.5)).toEqual([]);
    });

    it('skips sections with too few distinctive fact tokens to score', () => {
        expect(computeBatchCoverage('# Hi\n\nShort note.', [], 0.5)).toEqual([]);
    });

    it('treats headerless text as a single section', () => {
        const text = 'The Edict of Coals of 1147 fines offenders 500 crowns, with conviction rates above 90% in the Pyre Courts.';
        const flagged = computeBatchCoverage(text, [], 0.5);
        expect(flagged).toHaveLength(1);
        expect(flagged[0].missingFacts.length).toBeGreaterThan(0);
    });

    it('returns [] for empty or non-string input', () => {
        expect(computeBatchCoverage('', [], 0.5)).toEqual([]);
        expect(computeBatchCoverage(null, [], 0.5)).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// Ledger (entries written so far)
// ---------------------------------------------------------------------------
describe('buildLedgerText', () => {
    const entries = [
        { entry_type: 'character', name: 'Bulwark', aliases: ['Eleanor Graves'], hidden: false, body: 'Bulwark is the lead hero of Ironclad Agency. Her Spark turns her skin to metal.' },
        { entry_type: 'organization', name: 'The Ashen Circle', aliases: [], hidden: false, body: 'The Ashen Circle is a cult. It meets at midnight.' },
        { entry_type: 'character', name: 'Bulwark: Hidden truth', aliases: [], hidden: true, body: 'Her metal form is killing her.' },
    ];

    it('is empty when nothing has been written yet', () => {
        expect(buildLedgerText([], 'any text')).toBe('');
    });

    it('shows a mentioned entry in full and the others by first sentence', () => {
        const text = buildLedgerText(entries, 'Later, the Ashen  Circle moved north.');
        expect(text).toContain('- The Ashen Circle [organization]\nThe Ashen Circle is a cult. It meets at midnight.');
        expect(text).toContain('- Bulwark [character] (also called: Eleanor Graves)\nBulwark is the lead hero of Ironclad Agency. […]');
        expect(text).not.toContain('skin to metal');
    });

    it('matches on an alias', () => {
        expect(buildLedgerText(entries, 'Eleanor Graves resigned.')).toContain('skin to metal');
    });

    it('shows sub-entries of a mentioned parent in full', () => {
        const text = buildLedgerText(entries, 'Bulwark resigned.');
        expect(text).toContain('- Bulwark: Hidden truth [character, hidden]\nHer metal form is killing her.');
    });

    it('shows entries from the section being continued in full', () => {
        const text = buildLedgerText(entries, 'It kept growing.', { alwaysFull: new Set([entries[1]]) });
        expect(text).toContain('It meets at midnight.');
    });

    it("shows names, types and aliases only with detail 'names'", () => {
        const text = buildLedgerText(entries, 'Bulwark and the Ashen Circle.', { detail: 'names', alwaysFull: new Set([entries[0]]) });
        expect(text).toBe('- Bulwark [character] (also called: Eleanor Graves)\n\n- The Ashen Circle [organization]\n\n- Bulwark: Hidden truth [character, hidden]');
    });

    it('drops the first-sentence summaries once the ledger is very large and enforces MAX_LEDGER_CHARS ceiling', () => {
        const many = Array.from({ length: 2000 }, (_, i) => ({ entry_type: 'item', name: `Relic ${i}`, aliases: [], body: `Relic ${i} is an artifact of the old world with a long and storied history. ${'x'.repeat(40)}` }));
        const text = buildLedgerText(many, 'Nothing here names any of them.');
        expect(text.length).toBeLessThanOrEqual(MAX_LEDGER_CHARS);
        expect(text).toContain('- Relic 1999 [item]');
        expect(text).not.toContain('is an artifact');
    });

    it('matches partial surname tokens from multi-word aliases/names (e.g. Graves -> Eleanor Graves)', () => {
        const text = buildLedgerText(entries, 'Commander Graves inspected the perimeter.');
        expect(text).toContain('Her Spark turns her skin to metal.');
    });

    it('requires BOTH parent and part words for normal <Parent>: <Part> sub-entries so mentioning parent alone does not dump all sub-entries', () => {
        const circleEntries = [
            { entry_type: 'organization', name: 'The Ashen Circle', aliases: [], hidden: false, body: 'The Ashen Circle is a secretive cult. It operates across three provinces.' },
            { entry_type: 'concept', name: 'Ashen Circle: Blood Rituals', aliases: [], hidden: false, body: 'Blood rituals mark key calendar dates. Secret crimson incantation details performed at winter solstice.' },
            { entry_type: 'concept', name: 'Ashen Circle: Membership Hierarchy', aliases: [], hidden: false, body: 'The order uses tiered ranks. Initiate ranks include Ember, Cinder, and Pyre.' },
        ];
        const parentOnly = buildLedgerText(circleEntries, 'The Ashen Circle arrived in the capital.');
        expect(parentOnly).toContain('It operates across three provinces.');
        expect(parentOnly).not.toContain('Secret crimson incantation details');
        expect(parentOnly).not.toContain('Initiate ranks include');

        const withPart = buildLedgerText(circleEntries, 'The Ashen Circle performed dark rituals in the crypt.');
        expect(withPart).toContain('Secret crimson incantation details');
        expect(withPart).not.toContain('Initiate ranks include');
    });
});

describe('buildReformatMessages', () => {
    it('splits static instructions into system and per-batch notes/text into user, including contradiction attribution rule', () => {
        const msgs = buildReformatMessages('Some lore text.', { headingPath: 'World › Lore' });
        expect(msgs.system).toContain('You are building a structured lorebook');
        expect(msgs.system).toMatch(/contradicts a fact/i);
        expect(msgs.user).toContain('World › Lore');
        expect(msgs.user).toContain('TEXT:\nSome lore text.');
        expect(msgs.user).not.toContain('You are building a structured lorebook');
    });

    it('falls back to single user message when customPrompt is provided', () => {
        const msgs = buildReformatMessages('MY TEXT', { customPrompt: 'Custom.\n{{text}}' });
        expect(msgs.system).toBe('');
        expect(msgs.user).toBe('Custom.\nMY TEXT');
    });
});

describe('validateReformatExtension', () => {
    it('accepts an addition to an existing entry', () => {
        const { ok, extension } = validateReformatExtension({ op: 'extend', name: ' Bulwark ', body: ' She retired in 2020. ', aliases: ['The Wall', 'bulwark'], keywords: ['retirement'], relationships: [{ target: 'Solaris', type: 'trained' }] });
        expect(ok).toBe(true);
        expect(extension).toEqual({
            name: 'Bulwark',
            aliases: ['The Wall'],
            affiliation: '',
            relationships: [{ target: 'Solaris', type: 'trained' }],
            keywords: ['retirement'],
            body: 'She retired in 2020.',
        });
    });

    it('accepts an extension that only adds an alias', () => {
        expect(validateReformatExtension({ op: 'extend', name: 'Bulwark', aliases: ['The Wall'] }).ok).toBe(true);
    });

    it('rejects an extension with no name or nothing to add', () => {
        expect(validateReformatExtension({ op: 'extend', body: 'text' }).ok).toBe(false);
        expect(validateReformatExtension({ op: 'extend', name: 'Bulwark', body: '  ' }).ok).toBe(false);
        expect(validateReformatExtension('Bulwark').ok).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// Pass 0: Document skeleton & Entry plan
// ---------------------------------------------------------------------------

describe('Pass 0 entry planning helpers', () => {
    it('builds a compact heading+preview skeleton including bolded list terms and respects maxChars', () => {
        const longPara = 'First concise sentence describing the section. Second helpful sentence. ' + 'Extra filler sentence with minor detail. '.repeat(25);
        const doc = [
            '# World Bible',
            '## Foundation',
            '### Scale',
            'The whole planet, with the United States as the primary focus.',
            '## Android Technology',
            longPara,
            '- **The Lattice:** Relay satellite network completed in 2063.',
            '- **Lunar Works:** South pole installation established in 2065.',
            '## MIIRA',
            longPara,
        ].join('\n\n');

        const skeleton = buildDocumentSkeleton(doc, { maxChars: 1200 });
        expect(skeleton.length).toBeLessThanOrEqual(1200);
        expect(skeleton).toContain('## Android Technology');
        expect(skeleton).toContain('- **The Lattice:**');
        expect(skeleton).toContain('- **Lunar Works:**');
        expect(skeleton).toContain('## MIIRA');
        expect(skeleton).not.toContain('Extra filler sentence with minor detail. Extra filler sentence');
    });

    it('samples headerless text cleanly within maxChars', () => {
        const prose = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} discusses faction ${i} in the borderlands.`).join('\n\n');
        const skeleton = buildDocumentSkeleton(prose, { maxChars: 800 });
        expect(skeleton.length).toBeLessThanOrEqual(800);
        expect(skeleton).toContain('Paragraph 0');
    });

    it('builds system/user messages for Pass 0 planning', () => {
        const msgs = buildEntryPlanMessages('# World\n## MIIRA\nAn android singer.', { sourceName: 'the_rescaled_world.md', contentType: 'document' });
        expect(msgs.system).toMatch(/canonical entry list/i);
        expect(msgs.system).toMatch(/global setting baselines/i);
        expect(msgs.user).toContain('DOCUMENT: the_rescaled_world.md (document)');
        expect(msgs.user).toContain('## MIIRA');
    });

    it('validates, normalizes, and dedupes entry plans (allowing public + hidden pair)', () => {
        const plan = validateEntryPlan({
            entries: [
                { name: ' MIIRA ', entry_type: 'character', aliases: ['Glass Meadow', 'miira'], hidden: false, scope: 'Complete singer profile across all eras' },
                { name: 'miira', entry_type: 'character', hidden: false, scope: 'duplicate ignored' },
                { name: 'MIIRA: Hidden truth', entry_type: 'character', hidden: true, scope: 'Secret Withdrawn history' },
                { name: 'UnknownType', entry_type: 'made_up', aliases: [], scope: 'Coerced to other' },
                { name: '', entry_type: 'concept' },
            ],
            skip: ['Scale / Premise (global setting baseline)', 'Scale / Premise (global setting baseline)'],
        });

        expect(plan.ok).toBe(true);
        expect(plan.entries).toHaveLength(3);
        expect(plan.entries[0]).toEqual({
            name: 'MIIRA',
            entry_type: 'character',
            aliases: ['Glass Meadow'],
            hidden: false,
            scope: 'Complete singer profile across all eras',
        });
        expect(plan.entries[1].hidden).toBe(true);
        expect(plan.entries[2].entry_type).toBe('other');
        expect(plan.skip).toEqual(['Scale / Premise (global setting baseline)']);
    });

    it('formats a validated plan compactly and enforces MAX_ENTRY_PLAN_CHARS', () => {
        const formatted = formatEntryPlanForPrompt({
            entries: [
                { name: 'MIIRA', entry_type: 'character', aliases: ['Glass Meadow'], hidden: false, scope: 'All eras' },
                { name: 'MIIRA: Hidden truth', entry_type: 'character', aliases: [], hidden: true, scope: 'Withdrawn secret' },
            ],
            skip: ['Scale (global baseline)'],
        });
        expect(formatted).toContain('PLANNED ENTRIES:');
        expect(formatted).toContain('- MIIRA [character] (aliases: Glass Meadow) — All eras');
        expect(formatted).toContain('- MIIRA: Hidden truth [character, hidden] — Withdrawn secret');
        expect(formatted).toContain('SKIP (meta / global baseline');

        const huge = formatEntryPlanForPrompt({
            entries: Array.from({ length: 400 }, (_, i) => ({
                name: `Entity ${i}`, entry_type: 'concept', aliases: [], hidden: false, scope: 'A fairly descriptive scope sentence '.repeat(4),
            })),
        });
        expect(huge.length).toBeLessThanOrEqual(MAX_ENTRY_PLAN_CHARS);
        expect(MAX_SKELETON_CHARS).toBeGreaterThan(0);
    });
});

// ---------------------------------------------------------------------------
// Selective Consolidation (Polish) Pass helpers
// ---------------------------------------------------------------------------

describe('Selective polish pass helpers', () => {
    const original = {
        entry_type: 'character',
        name: 'MIIRA',
        aliases: [],
        hidden: false,
        relationships: [{ target: 'Lumina', type: 'broadcasts on' }],
        body: 'MIIRA is an android singer built in the form of a young doe. In 2054 she released Field Recordings. In a 2055 interview she said: "I write for ears that are mostly gone. Someone should." In 2058 Lumina began closing every weekly Bulletin with one of MIIRA\'s songs. MIIRA released Field Recordings in 2054 after four years of silence.',
    };

    it('builds system and user polish messages with current body and relationships', () => {
        const msgs = buildConsolidationMessages(original);
        expect(msgs.system).toMatch(/Preserve every direct quotation WORD FOR WORD/);
        expect(msgs.user).toContain('ENTRY: MIIRA (character)');
        expect(msgs.user).toContain('I write for ears that are mostly gone.');
    });

    it('accepts a clean polished entry that preserves quotes and facts', () => {
        const res = validateConsolidatedEntry({
            body: 'MIIRA is an android singer in the form of a young doe. After four years of silence she released Field Recordings in 2054, stating in a 2055 interview: "I write for ears that are mostly gone. Someone should." Since 2058, Lumina has closed each weekly Bulletin with one of her songs.',
            relationships: [{ target: 'The Bulletin', type: 'closes each broadcast of' }],
        }, original);
        expect(res.ok).toBe(true);
        expect(res.body).toContain('I write for ears that are mostly gone. Someone should.');
        expect(res.relationships).toEqual([{ target: 'The Bulletin', type: 'closes each broadcast of' }]);
    });

    it('rejects a polished body that drops or alters a substantial direct quotation', () => {
        const res = validateConsolidatedEntry({
            body: 'MIIRA is an android singer in the form of a young doe. After four years of silence she released Field Recordings in 2054, remarking in 2055 that she writes for ears that are mostly gone because somebody ought to. Since 2058 her songs close the Bulletin.',
            relationships: [],
        }, original);
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('dropped_quote');
    });

    it('rejects a polished body that catastrophically over-compresses a long entry', () => {
        const res = validateConsolidatedEntry({
            body: 'MIIRA is a singer. "I write for ears that are mostly gone. Someone should."',
            relationships: [],
        }, { ...original, body: original.body + ' ' + 'Additional distinct historical facts about concerts and petitions. '.repeat(8) });
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('over_compressed');
    });
});

// ---------------------------------------------------------------------------
// Coverage check: synthesis-friendly hard-fact & baseline filtering
// ---------------------------------------------------------------------------

describe('computeBatchCoverage — synthesis & baseline rules', () => {
    it('does not flag intentionally skipped global-baseline sections like Scale, Premise, Reality rules, or Divergence', () => {
        const doc = [
            '### Premise',
            'Soft science fiction set after an AI catastrophe in 2050 and 2080 across "The Rescaled World" with Lumina Network.',
            '',
            '### Scale',
            'The whole planet, with the United States of America as the primary focus across 38 regions and 280 million people.',
            '',
            '### Reality rules',
            'Nothing supernatural exists between the 2030s and 2050s in the United States.',
        ].join('\n');
        expect(computeBatchCoverage(doc, [], 0.5)).toEqual([]);
    });

    it('does not flag clean paraphrasing of prose words when all hard facts (dates, figures, proper nouns, quotes) are preserved', () => {
        const source = '## Reserves\n\nIn 2053, Lumina issued the Reserve Charter establishing 38 reserves across the United States and enforcing "ration tension" protocols.';
        const synthesized = [{
            name: 'The Reserves',
            aliases: ['Reserve Charter'],
            keywords: ['ration tension'],
            body: 'Created under the 2053 Reserve Charter by Lumina, the system comprises 38 reserves in the United States where "ration tension" arises.',
        }];
        expect(computeBatchCoverage(source, synthesized, 0.5)).toEqual([]);
    });
});

