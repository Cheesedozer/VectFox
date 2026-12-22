/**
 * The "Last Search" window: what the last lorebook and document (ChunkBase) searches found, and why
 * each result was or wasn't used. EventBase is not included. The markup is in ui/console/last-search.js.
 */
import { getLastSearchDebug, getQueryHistory } from '../core/search-debug-data.js';
import { button } from './console/form.js';
import { lastSearchMarkup, resultsMarkup } from './console/last-search.js';
import { closeWindow, openWindow } from './console/shell.js';

const ID = 'VectFox_search_debug_modal';

export function openSearchDebugModal() {
    if (!getLastSearchDebug()) {
        toastr.info('No lorebook or document search yet. Send a message first. Chat memories (EventBase) are not shown here.', 'VectFox');
        return;
    }
    const history = [...getQueryHistory()]; // A search that runs meanwhile must not change what is shown.
    let shown = 0;

    const root = openWindow({
        id: ID,
        title: 'Last search',
        place: 'search',
        closeId: 'VectFox_search_debug_close',
        body: lastSearchMarkup(history, shown),
        footer: button('VectFox_copy_diagnostic', 'Copy as text'),
    });
    root.addEventListener('change', ({ target }) => {
        if (target.id === 'VectFox_debug_history') {
            shown = Number(target.value);
            root.querySelector('.vf-window-body').innerHTML = lastSearchMarkup(history, shown);
            root.querySelector('#VectFox_debug_history').focus();
        } else if (target.name === 'vectfox_debug_stage') {
            root.querySelector('#VectFox_debug_results').innerHTML = resultsMarkup(history[shown], target.value);
        }
    });
    root.querySelector('#VectFox_copy_diagnostic').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(generateDiagnosticDump(history[shown]));
            toastr.success('Copied', 'VectFox');
        } catch (err) {
            console.error('VectFox: Failed to copy the last search:', err);
            toastr.error('Could not copy it.', 'VectFox');
        }
    });
}

export const closeSearchDebugModal = () => closeWindow(ID);

/**
 * Generates diagnostic dump for debugging
 */
function generateDiagnosticDump(data) {
    const d = data;
    const s = d.settings;
    const st = d.stages;

    // Chunk fates - readable format
    const fates = Object.values(d.chunkFates || {});
    const fatesSummary = fates.map(f => {
        const journey = f.stages.map(s => {
            const status = s.fate === 'passed' ? '✓' : s.fate === 'dropped' ? '✗' : '→';
            return `${s.stage}${status}`;
        }).join(' → ');
        const result = f.finalFate === 'dropped'
            ? `DROPPED at ${f.droppedAt}: ${f.finalReason || 'unknown'}`
            : f.finalFate === 'injected' ? 'INJECTED' : 'unknown';
        return `  [${String(f.hash).slice(0,10)}] ${journey}\n    Result: ${result}`;
    });

    // Trace - readable
    const startTime = d.trace?.[0]?.time || d.timestamp;
    const traceLines = (d.trace || []).map(t => {
        const ms = t.time - startTime;
        const details = Object.entries(t)
            .filter(([k]) => !['time', 'stage', 'action'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(', ');
        return `  +${String(ms).padStart(4)}ms [${t.stage.padEnd(12)}] ${t.action}${details ? '\n           ' + details : ''}`;
    });

    // Injection info - skipped duplicates (chunks already in context)
    const skippedCount = d.stats?.skippedDuplicates || 0;
    const injectionInfo = skippedCount > 0
        ? `  ${skippedCount} chunks skipped (already in current chat context)`
        : '  No chunks skipped';

    // Build human-readable dump
    const dump = `VectFox DEBUG DUMP
${'='.repeat(50)}
Time: ${new Date(d.timestamp).toLocaleString()}
Collection: ${d.collectionId}

SETTINGS
  Threshold: ${s.threshold}
  Top K: ${s.topK}
  Chat Length: ${s.chatLength ?? 'unknown'} messages

PIPELINE RESULTS
  Vector Search: ${st.initial?.length || 0} chunks retrieved
  After Threshold: ${st.afterThreshold?.length || 0} passed (threshold: ${s.threshold})
  After Conditions: ${st.afterConditions?.length || 0} passed
  Final Injected: ${st.injected?.length || 0}

INITIAL SCORES (top 10)
  ${st.initial?.slice(0, 10).map((c, i) => {
      const parts = [`#${i+1}: ${c.score?.toFixed(3)}`];
      if (c.originalScore !== undefined && c.originalScore !== c.score) {
          parts.push(`(vector: ${c.originalScore?.toFixed(3)}`);
          if (c.keywordBoost && c.keywordBoost !== 1.0) {
              parts.push(`× ${c.keywordBoost?.toFixed(2)}x boost`);
          }
          parts.push(')');
      }
      if (c.matchedKeywordsWithWeights?.length > 0) {
          const kwStr = c.matchedKeywordsWithWeights.map(k =>
              k.weight !== 1.5 ? `${k.text}(${k.weight}x)` : k.text
          ).join(', ');
          parts.push(`[keywords: ${kwStr}]`);
      } else if (c.matchedKeywords?.length > 0) {
          parts.push(`[keywords: ${c.matchedKeywords.join(', ')}]`);
      }
      parts.push(`[${String(c.hash).slice(0,8)}]`);
      return parts.join(' ');
  }).join('\n  ') || 'none'}

INJECTION STATUS
${injectionInfo}
  Skipped: ${skippedCount} chunks (already in context)
  Injected: ${st.injected?.length || 0} chunks

CHUNK FATES
${fatesSummary.join('\n\n') || '  none'}

TRACE LOG
${traceLines.join('\n') || '  none'}

QUERY (full)
  ${d.query?.replace(/\n/g, '\n  ') || 'empty'}
${'='.repeat(50)}`;

    return dump;
}
