/** "Test a search": what each of the three searches would add to the prompt for a message, without sending anything. */
import { getContext } from '../../../../extensions.js';
import { rearrangeChat } from '../core/chat-vectorization.js';
import { runEventBaseRetrieval } from '../core/eventbase-workflow.js';
import { getSettings } from '../core/settings-store.js';
import { runLorebookWIDryRun } from '../core/world-info-integration.js';
import { esc } from './console/form.js';
import { openWindow } from './console/shell.js';

const found = (count, one, many) => `${count ?? '?'} ${count === 1 ? one : many}`;

/** The three searches: name, how to run it, and what to say about its result. */
const SEARCHES = [
    {
        id: 'eb', name: 'Chat memories',
        run: ({ chat, settings, testMessage }) => runEventBaseRetrieval({ chat, searchText: testMessage, settings, dryRun: true, testMessage }),
        count: result => found(result.eventCount, 'memory', 'memories'),
        nothing: result => {
            const searched = (result?.lockedCollectionsCount ?? 0) + (result?.archiveCollectionsCount ?? 0);
            return searched === 0 ? 'No chat memories are used in this chat.'
                : `Searched ${found(searched, 'collection', 'collections')}, and nothing matched. Try a more specific message, or lower the relevance.`;
        },
    },
    {
        id: 'cb', name: 'Documents',
        run: ({ chat, settings, testMessage }) => rearrangeChat(chat, settings, 'normal', { dryRun: true, testMessage }),
        count: result => found(result.chunkCount, 'entry', 'entries'),
        nothing: result => (result?.noCollections ? 'No documents are turned on.'
            : result?.noActive ? 'The rules or locks of your documents keep them out of this chat.'
                : result?.allDuplicates ? 'Everything that matched is still in your recent messages.' : 'Nothing matched.'),
    },
    {
        id: 'lb', name: 'Lorebooks',
        run: ({ chat, settings, testMessage }) => runLorebookWIDryRun({ chat, testMessage, settings }),
        count: result => found(result.entryCount, 'entry', 'entries'),
        nothing: result => (result?.disabled ? 'Lorebook search is off in the settings.'
            : result?.noCollections ? 'No lorebook has been added yet.' : 'Nothing matched.'),
    },
];

export function openQueryTestModal() {
    const root = openWindow({
        id: 'VectFox_query_tester_modal',
        title: 'Test a search',
        subtitle: 'See what a message would bring back. Nothing is sent.',
        place: 'search',
        closeId: 'VectFox_qtester_close',
        body: `
            <label for="VectFox_qtester_input"><b>Your message</b></label>
            <textarea class="vf-field" id="VectFox_qtester_input" rows="3" placeholder="Do you remember how I rescued you?"></textarea>
            <div class="vf-buttons"><button type="button" class="vf-btn vf-btn-main" id="VectFox_qtester_run">Search</button></div>
            <div id="VectFox_qtester_result" role="status"></div>`,
    });
    const input = root.querySelector('#VectFox_qtester_input');
    const run = root.querySelector('#VectFox_qtester_run');
    const result = root.querySelector('#VectFox_qtester_result');
    input.focus();

    run.addEventListener('click', async () => {
        const testMessage = input.value.trim();
        if (!testMessage) {
            toastr.warning('Write a message first.', 'VectFox');
            input.focus();
            return;
        }
        run.disabled = true;
        result.innerHTML = '<p>Searching…</p>';
        const context = { chat: getContext().chat, settings: getSettings(), testMessage };
        // One that fails must not hide what the others found.
        const outcomes = await Promise.allSettled(SEARCHES.map(async search => search.run(context)));
        result.innerHTML = SEARCHES.map(({ id, name, count, nothing }, i) => {
            const { value, reason } = outcomes[i];
            if (reason) console.error(`VectFox: Test search failed (${name})`, reason);
            const text = value?.injectionText;
            return `
                <h3>${name}</h3>
                <p id="VectFox_qtester_meta_${id}"${reason ? ' class="vf-warning"' : ''}>${esc(reason ? `The search failed: ${reason.message || reason}` : text ? `Found ${count(value)}.` : nothing(value))}</p>
                ${text ? `<pre id="VectFox_qtester_output_${id}" tabindex="0">${esc(text)}</pre>` : ''}`;
        }).join('');
        run.disabled = false;
    });
}
