// @vitest-environment jsdom
/**
 * Unit tests for core/wiki-html-to-markdown.js
 *
 * Verifies MediaWiki & Fandom `action=parse` HTML -> Markdown conversion across
 * real-world wiki page structures: Portable Infoboxes, MediaWiki infoboxes,
 * complex/nested tables with colspan/rowspan, tabbers, navboxes, galleries,
 * citations, boilerplate section stripping (keeping Trivia & Quotes), literal
 * angle brackets, and heading level clamping.
 */

import { describe, it, expect } from 'vitest';
import { htmlToMarkdown, stripBoilerplateSections } from '../core/wiki-html-to-markdown.js';

describe('htmlToMarkdown — infoboxes', () => {
    it('extracts Fandom Portable Infobox fields cleanly while dropping portrait images and nav', () => {
        const html = `
            <div class="mw-parser-output">
                <aside class="portable-infobox pi-background">
                    <h2 class="pi-item pi-title">Astarion</h2>
                    <figure class="pi-item pi-image"><img src="astarion.png" alt="Astarion"><figcaption>Portrait</figcaption></figure>
                    <section class="pi-item pi-group">
                        <h2 class="pi-item pi-header">Biographical information</h2>
                        <div class="pi-item pi-data">
                            <h3 class="pi-data-label">Race</h3>
                            <div class="pi-data-value"><a href="/wiki/High_Elf">High Elf</a> (Vampire Spawn)</div>
                        </div>
                        <div class="pi-item pi-data">
                            <h3 class="pi-data-label">Class</h3>
                            <div class="pi-data-value"><ul><li>Rogue</li><li>Arcane Trickster</li></ul></div>
                        </div>
                        <div class="pi-item pi-data">
                            <h3 class="pi-data-label">Age</h3>
                            <div class="pi-data-value">239<br>(39 when turned)</div>
                        </div>
                    </section>
                    <div class="pi-navigation">Prev | Next</div>
                </aside>
                <p><b>Astarion Ancunín</b> is a companion in <i>Baldur's Gate 3</i>.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).toContain('### Biographical information');
        expect(md).toContain('Race: High Elf (Vampire Spawn)');
        expect(md).toContain('Class: Rogue; Arcane Trickster');
        expect(md).toContain('Age: 239; (39 when turned)');
        expect(md).toContain("Astarion Ancunín is a companion in Baldur's Gate 3.");
        expect(md).not.toContain('Portrait');
        expect(md).not.toContain('Prev | Next');
        expect(md).not.toContain('[1]');
    });

    it('extracts standard MediaWiki table.infobox rows cleanly', () => {
        const html = `
            <div class="mw-parser-output">
                <table class="infobox">
                    <tbody>
                        <tr><th colspan="2">Gale of Waterdeep</th></tr>
                        <tr><td colspan="2"><img src="gale.png"></td></tr>
                        <tr><th colspan="2">Details</th></tr>
                        <tr><th>Affiliation</th><td><a href="/wiki/Mystra">Church of Mystra</a></td></tr>
                        <tr><th>Hometown</th><td>Waterdeep</td></tr>
                    </tbody>
                </table>
                <p>Gale is a wizard.</p>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).toContain('### Details');
        expect(md).toContain('Affiliation: Church of Mystra');
        expect(md).toContain('Hometown: Waterdeep');
        expect(md).toContain('Gale is a wizard.');
    });
});

describe('htmlToMarkdown — tables (colspan, rowspan, nested tables)', () => {
    it('expands colspan and rowspan accurately and flattens nested tables without truncation', () => {
        const html = `
            <div class="mw-parser-output">
                <table class="wikitable">
                    <caption>Spell Progression</caption>
                    <thead>
                        <tr><th>Level</th><th>Spell</th><th>Details</th></tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td rowspan="2">1</td>
                            <td>Magic Missile</td>
                            <td>
                                <table class="inner"><tr><td>Damage</td><td>3x 1d4+1 Force</td></tr></table>
                            </td>
                        </tr>
                        <tr>
                            <td>Shield</td>
                            <td>+5 AC reaction</td>
                        </tr>
                        <tr>
                            <td>3</td>
                            <td colspan="2">Fireball (8d6 Fire)</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).toContain('### Spell Progression');
        expect(md).toContain('Level: 1; Spell: Magic Missile; Details: Damage: 3x 1d4+1 Force');
        expect(md).toContain('Level: 1; Spell: Shield; Details: +5 AC reaction');
        expect(md).toContain('Level: 3; Spell: Fireball (8d6 Fire); Details: Fireball (8d6 Fire)');
    });
});

describe('htmlToMarkdown — tabs (WDS tabber, TabberNeue, classic tabber)', () => {
    it('preserves every tab label and panel body from Fandom wds-tabber and TabberNeue', () => {
        const html = `
            <div class="mw-parser-output">
                <div class="wds-tabber">
                    <div class="wds-tabs__wrapper">
                        <ul class="wds-tabs">
                            <li class="wds-tabs__tab"><div class="wds-tabs__tab-label">Act 1</div></li>
                            <li class="wds-tabs__tab"><div class="wds-tabs__tab-label">Act 2</div></li>
                        </ul>
                    </div>
                    <div class="wds-tab__content"><p>Found near the crashed Nautiloid.</p></div>
                    <div class="wds-tab__content"><p>Visits Moonrise Towers.</p></div>
                </div>
                <div class="tabber">
                    <section class="tabber__section">
                        <article class="tabber__panel" data-mw-tabber-title="Honour Mode">
                            <p>Boss gains Legendary Actions.</p>
                        </article>
                    </section>
                </div>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).toContain('### Act 1\n\nFound near the crashed Nautiloid.');
        expect(md).toContain('### Act 2\n\nVisits Moonrise Towers.');
        expect(md).toContain('### Honour Mode\n\nBoss gains Legendary Actions.');
    });
});

describe('htmlToMarkdown — junk removal & boilerplate section stripping (D7.A)', () => {
    it('strips navboxes, galleries, thumbs, edit links, TOC, refs, and boilerplate sections while keeping Trivia & Quotes', () => {
        const html = `
            <div class="mw-parser-output">
                <div id="toc" class="toc">Contents: 1 History 2 Quotes</div>
                <div class="hatnote">For other uses, see Shadowheart (disambiguation).</div>
                <div class="thumb tright"><div class="thumbinner"><img src="x.png"><div class="thumbcaption">250px caption junk</div></div></div>
                <h2><span class="mw-headline">Biography</span><span class="mw-editsection">[edit]</span></h2>
                <p>She was raised in the Cloister of Sombre Embrace.<sup class="reference">[1]</sup></p>
                <h2>Quotes</h2>
                <blockquote>"I have a mission to complete."</blockquote>
                <h2>Trivia</h2>
                <ul><li>Her real name is Jenevelle Hallowleaf.</li></ul>
                <h2>Gallery</h2>
                <div class="wikia-gallery">File:Pic1.png</div>
                <p>Extra gallery caption that should be dropped with the section.</p>
                <h2>See also</h2>
                <ul><li>Shar</li><li>Selûne</li></ul>
                <h2>References</h2>
                <div class="reflist"><ol><li>Game dialogue line 42.</li></ol></div>
                <h2>External links</h2>
                <ul><li>Official Site</li></ul>
                <table class="navbox"><tr><td>All 80 Characters: Lae'zel | Wyll | Karlach | Minthara</td></tr></table>
                <div class="catlinks">Categories: Companions</div>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).toContain('## Biography');
        expect(md).toContain('She was raised in the Cloister of Sombre Embrace.');
        expect(md).toContain('## Quotes');
        expect(md).toContain('> "I have a mission to complete."');
        expect(md).toContain('## Trivia');
        expect(md).toContain('- Her real name is Jenevelle Hallowleaf.');

        // Junk & boilerplate must be gone
        expect(md).not.toContain('[edit]');
        expect(md).not.toContain('Contents:');
        expect(md).not.toContain('250px caption junk');
        expect(md).not.toContain('## Gallery');
        expect(md).not.toContain('Extra gallery caption');
        expect(md).not.toContain('## See also');
        expect(md).not.toContain('## References');
        expect(md).not.toContain('## External links');
        expect(md).not.toContain('All 80 Characters');
        expect(md).not.toContain('Categories:');
    });

    it('clamps h1 to ## so # stays exclusive to page title, and preserves literal angle brackets & multiple spaces', () => {
        const html = `
            <div class="mw-parser-output">
                <h1>Top Section</h1>
                <p>Value is &lt;unknown&gt; and x &lt; y &gt; z, with   spaces   kept inline.</p>
                <h2>Sub Section</h2>
                <p>Plain prose.</p>
            </div>
        `;
        const md = htmlToMarkdown(html);
        expect(md).not.toMatch(/^# /m);
        expect(md).toContain('## Top Section');
        expect(md).toContain('Value is <unknown> and x < y > z, with spaces kept inline.');
        expect(md).toContain('## Sub Section');
    });

    it('strips nested subsections under a boilerplate heading and resumes on the next sibling heading', () => {
        const input = [
            '## Lore',
            'Important lore.',
            '## Notes',
            'Editor note.',
            '### Footnote sub-list',
            'Sub-note.',
            '## Trivia',
            'Fun fact.',
        ].join('\n');
        const out = stripBoilerplateSections(input);
        expect(out).toContain('## Lore');
        expect(out).toContain('Important lore.');
        expect(out).not.toContain('Editor note.');
        expect(out).not.toContain('Sub-note.');
        expect(out).toContain('## Trivia');
        expect(out).toContain('Fun fact.');
    });
});
