/**
 * Unit tests for prepareLorebookContent (core/lorebook-content-preparer.js)
 *
 * Focus: per_entry title inclusion (PR #2 fix). Tests the four minimum cases
 * from plans/semantic-wi-activation-pr1-followups.md §Follow-up 4, plus
 * combined-strategy regression guards.
 *
 * The function is tested directly from its extracted module (no ST globals
 * needed). cleanText is mocked as a passthrough so assertions are not
 * sensitive to cleaning rules.
 */

import { describe, it, expect, vi } from 'vitest';

// text-cleaning.js imports ST globals; mock the whole module so we never
// touch ../../../../extensions.js or any other SillyTavern path.
vi.mock('../core/text-cleaning.js', () => ({
    cleanText: vi.fn((t) => (t ?? '').trim()),
    cleanContentOrNull: vi.fn((t) => {
        const trimmed = (t ?? '').trim();
        return trimmed ? trimmed : null;
    }),
}));

import { prepareLorebookContent, stripLeadingEntryTitle } from '../core/lorebook-content-preparer.js';

// ============================================================================
// HELPERS
// ============================================================================

function bare(content) {
    return { content };
}
function withComment(comment, content) {
    return { comment, content };
}
function withName(name, content) {
    return { name, content };
}
function withKey(keys, content) {
    return { key: keys, content };
}

// ============================================================================
// per_entry — clean body text (title lives in metadata.name / entryName)
// ============================================================================

describe('prepareLorebookContent — per_entry strategy', () => {
    const settings = { strategy: 'per_entry' };

    it('keeps entry body free of # comment prefix when entry has comment', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('Dragon Queen', 'A fearsome ruler.')] },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('A fearsome ruler.');
        expect(result.entries[0].comment).toBe('Dragon Queen');
    });

    it('keeps entry body free of # name prefix when entry has name', () => {
        const result = prepareLorebookContent(
            { entries: [withName('Crystal Cave', 'A glittering cavern.')] },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('A glittering cavern.');
    });

    it('keeps entry body free of # key[0] prefix when entry has only key', () => {
        const result = prepareLorebookContent(
            { entries: [withKey(['dragon', 'fire'], 'Breathes fire.')] },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('Breathes fire.');
    });

    it('strips redundant leading title lines from entry content when matching title', () => {
        const result = prepareLorebookContent(
            {
                entries: [
                    withComment('Dragon Queen', '# Dragon Queen\nA fearsome ruler.'),
                    withComment('Crystal Cave', '## Crystal Cave\n\nA glittering cavern.'),
                    withComment('Iron Guild', '**Iron Guild**\nBlacksmiths of the north.'),
                    withComment('Shadow Pact', '[Shadow Pact]\nForbidden blood oath.'),
                    withComment('Silver Spire', 'Silver Spire:\nAncient tower of mages.'),
                    withComment('Runeblade', 'Runeblade\nForged in starlight.'),
                ],
            },
            settings,
        );
        expect(result.text).toEqual([
            'A fearsome ruler.',
            'A glittering cavern.',
            'Blacksmiths of the north.',
            'Forbidden blood oath.',
            'Ancient tower of mages.',
            'Forged in starlight.',
        ]);
    });

    it('preserves non-matching headings, inline title prose, and single-line title-only content', () => {
        expect(stripLeadingEntryTitle('# Overview\nA fearsome ruler.', 'Dragon Queen')).toBe('# Overview\nA fearsome ruler.');
        expect(stripLeadingEntryTitle('Dragon Queen: A fearsome ruler.', 'Dragon Queen')).toBe('Dragon Queen: A fearsome ruler.');
        expect(stripLeadingEntryTitle('# Dragon Queen', 'Dragon Queen')).toBe('# Dragon Queen');
    });

    it('returns bare content when entry has no comment, name, or key', () => {
        const result = prepareLorebookContent(
            { entries: [bare('Just raw lore text.')] },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('Just raw lore text.');
    });

    it('returns one text item per entry', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('A', 'Alpha.'), withComment('B', 'Beta.'), withComment('C', 'Gamma.')] },
            settings,
        );
        expect(result.text).toHaveLength(3);
        expect(result.entryCount).toBe(3);
    });

    it('filters entries with no content', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('HasContent', 'Some text.'), { comment: 'Empty', content: '' }, { comment: 'Null' }] },
            settings,
        );
        expect(result.text).toHaveLength(1);
        expect(result.text[0]).toBe('Some text.');
    });

    it('returns empty type for empty entries array', () => {
        const result = prepareLorebookContent({ entries: [] }, settings);
        expect(result.type).toBe('empty');
    });

    it('accepts entries via content field instead of entries field', () => {
        const result = prepareLorebookContent(
            { content: [withComment('Via content', 'Body.')] },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('Body.');
    });

    it('accepts entries as object and converts to array', () => {
        const result = prepareLorebookContent(
            { entries: { 0: withComment('Obj entry', 'Body.') } },
            settings,
        );
        expect(result.type).toBe('per_entry');
        expect(result.text[0]).toBe('Body.');
    });
});

// ============================================================================
// combined strategy — regression guard (title inclusion already worked here)
// ============================================================================

describe('prepareLorebookContent — combined strategy', () => {
    const settings = { strategy: 'combined' };

    it('prepends title before each entry content', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('Mayla', 'A succubus enchantress.')] },
            settings,
        );
        expect(result.type).toBe('combined');
        expect(result.text).toContain('# Mayla\nA succubus enchantress.');
    });

    it('joins multiple entries with separator', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('Mayla', 'Content A.'), withComment('Valerie', 'Content B.')] },
            settings,
        );
        expect(result.type).toBe('combined');
        expect(result.text).toContain('\n\n---\n\n');
        expect(result.text).toContain('# Mayla\n');
        expect(result.text).toContain('# Valerie\n');
    });

    it('omits separator when only one entry', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('Solo', 'Only entry.')] },
            settings,
        );
        expect(result.text).not.toContain('---');
    });

    it('falls back to bare content when entry has no header', () => {
        const result = prepareLorebookContent(
            { entries: [bare('Headerless lore.')] },
            settings,
        );
        expect(result.text).toBe('Headerless lore.');
    });

    it('entryCount reflects number of valid entries', () => {
        const result = prepareLorebookContent(
            { entries: [withComment('A', 'Content A.'), withComment('B', 'Content B.')] },
            settings,
        );
        expect(result.entryCount).toBe(2);
    });
});
