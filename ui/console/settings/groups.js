/**
 * What the Settings tab holds: groups > sections > rows. ui/ui-manager.js saves the values, by element ID.
 *
 * A row:
 *   id     element ID. Keep it when a row moves (smoke/settings-fields.json lists them all)
 *   type   switch | range | number | text | key | model | select | choice | area | action | note
 *   key    the saved setting, for "Changed"; left out, the row never counts as changed
 *   basic  shown in Essentials
 *   when   shown only while this is true of the settings
 *   was    words of its old name and place, for "Find any setting"
 *   out    ID of the element beside a range that shows its value
 *   status ID of an element below the hint that ui-manager fills in
 *   noReset no Undo link, because the control changes other settings too
 */
import { LANGUAGE_MODES } from '../../../core/language-modes.js';
import { MOTIONS, THEMES } from '../appearance.js';

const isQdrant = s => s.vector_backend === 'qdrant';
const usesNativeHybrid = s => isQdrant(s) && s.hybrid_native_prefer !== false;
const isHybrid = s => !usesNativeHybrid(s) && (s.keyword_scoring_method || 'hybrid') === 'hybrid';
const isBm25 = s => !usesNativeHybrid(s) && s.keyword_scoring_method === 'bm25';
const isWeighted = s => isHybrid(s) && s.hybrid_fusion_method === 'weighted';
const embedsWith = source => s => s.source === source;
/** Whether any feature uses this provider, so its key is asked for once. */
const uses = provider => s => [s.source, s.summarize_provider, s.agentic_retrieval_enabled && s.agentic_retrieval_provider, s.reformat_provider].includes(provider);

const PROVIDERS = { openrouter: 'OpenRouter', vllm: 'vLLM / custom' };
const SAME_AS_MAIN = { '': 'Same as main AI model', ...PROVIDERS };

export const GROUPS = [
    {
        id: 'basics',
        name: 'Basics',
        about: 'How much VectFox remembers, how picky it is, and where memories go.',
        presets: true,
        sections: [
            { rows: [
                { id: 'memory_amount', type: 'choice', label: 'Memory amount', hint: 'How many memories can be added to each reply.', basic: true, options: { low: 'Low', balanced: 'Balanced', high: 'High' } },
                { id: 'relevance', type: 'choice', label: 'Relevance', hint: 'How close a memory must be to what is happening now.', basic: true, was: 'relevance strictness', options: { relaxed: 'Relaxed', balanced: 'Balanced', strict: 'Strict' } },
                { id: 'VectFox_cjk_tokenizer_mode', key: 'cjk_tokenizer_mode', type: 'select', label: 'Story language', hint: 'Decides how words are split for keyword search, and the language of the built-in AI instructions. Traditional Chinese downloads a dictionary once (2 to 5 MB).', basic: true, was: 'CJK tokenizer mode core intl segmenter jieba', options: Object.fromEntries(LANGUAGE_MODES.map(m => [m.value, m.label])) },
            ] },
            { name: 'Place in the prompt', rows: [
                { id: 'VectFox_injection_position', key: 'position', type: 'select', label: 'Placement', hint: 'Where memories appear in the prompt.', basic: true, was: 'injection position core', options: { 1: 'In chat at a depth', 0: 'After main prompt', 2: 'Before main prompt' }, order: [1, 0, 2] },
                { id: 'VectFox_injection_depth', key: 'depth', type: 'range', min: 0, max: 50, step: 1, out: 'VectFox_injection_depth_value', label: 'Depth', hint: 'Messages from the end of the chat.', basic: true, was: 'injection depth core', when: s => (s.position ?? 1) === 1 },
                { id: 'VectFox_rag_context', key: 'rag_context', type: 'area', rows: 3, label: 'Text before all memories', hint: 'You can use {{user}} and {{char}}. Collections and entries can have their own text too.', was: 'global context prompt rag', placeholder: 'e.g. The following may be relevant to your conversation with {{user}}:' },
                { id: 'VectFox_rag_xml_tag', key: 'rag_xml_tag', type: 'text', label: 'Wrap memories in a tag', hint: 'Puts everything inside <tag>...</tag>. Empty for no tag.', was: 'global xml tag rag', placeholder: 'e.g. retrieved_context' },
            ] },
        ],
    },
    {
        id: 'connections',
        name: 'Connections',
        about: 'Where memories are stored, and which AI models do the work.',
        sections: [
            { name: 'Storage', rows: [
                { id: 'VectFox_vector_backend', key: 'vector_backend', type: 'select', label: 'Storage', hint: 'Standard needs no setup. Qdrant finds more and suits big collections, but needs the Similharity plugin.', basic: true, was: 'vector backend core database vectra', options: { standard: 'Standard (basic)', qdrant: 'Qdrant' } },
                { id: 'VectFox_qdrant_use_cloud', key: 'qdrant_use_cloud', type: 'switch', label: 'Use Qdrant Cloud', hint: 'Off uses a Qdrant server of your own.', basic: true, when: isQdrant },
                { id: 'VectFox_qdrant_url', key: 'qdrant_url', type: 'text', label: 'Qdrant Cloud address', basic: true, was: 'url', placeholder: 'https://xxx.cloud.qdrant.io', when: s => isQdrant(s) && s.qdrant_use_cloud },
                { id: 'VectFox_qdrant_api_key', type: 'key', label: 'Qdrant Cloud key', basic: true, was: 'api key', when: s => isQdrant(s) && s.qdrant_use_cloud },
                { id: 'VectFox_qdrant_host', key: 'qdrant_host', type: 'text', label: 'Qdrant host', basic: true, placeholder: 'localhost', when: s => isQdrant(s) && !s.qdrant_use_cloud },
                { id: 'VectFox_qdrant_port', key: 'qdrant_port', type: 'number', label: 'Qdrant port', basic: true, placeholder: '6333', when: s => isQdrant(s) && !s.qdrant_use_cloud },
                { id: 'VectFox_qdrant_multitenancy', key: 'qdrant_multitenancy', type: 'switch', label: 'One shared Qdrant collection', hint: 'Keeps everything in a single Qdrant collection, which uses less memory. Off keeps each kind of content apart.', was: 'multitenancy', when: isQdrant },
            ] },
            { name: 'Embedding model', rows: [
                { id: 'VectFox_source', key: 'source', type: 'select', label: 'Provider', hint: 'Turns text into searchable meaning.', basic: true, was: 'embedding provider source core', options: { transformers: 'Transformers (local)', ollama: 'Ollama', openrouter: 'OpenRouter', vllm: 'vLLM' } },
                { id: 'VectFox_openrouter_model', key: 'openrouter_model', type: 'model', label: 'Model', hint: 'Type a model ID, or choose from the list.', basic: true, was: 'openrouter embedding model', placeholder: 'google/gemini-embedding-2', when: embedsWith('openrouter') },
                { id: 'VectFox_ollama_model', key: 'ollama_model', type: 'text', label: 'Model', hint: 'Its name in your Ollama.', basic: true, was: 'ollama embedding model', placeholder: 'mxbai-embed-large', when: embedsWith('ollama') },
                { id: 'VectFox_vllm_model', key: 'vllm_model', type: 'text', label: 'Model', hint: 'Its name on your vLLM server.', basic: true, was: 'vllm embedding model', placeholder: 'Model name', when: embedsWith('vllm') },
                { id: 'VectFox_ollama_keep', key: 'ollama_keep', type: 'switch', label: 'Keep model in memory', was: 'ollama', when: embedsWith('ollama') },
                { id: 'VectFox_ollama_use_alt_endpoint', key: 'ollama_use_alt_endpoint', type: 'switch', label: 'Use another Ollama address', hint: 'Instead of the one set in SillyTavern.', was: 'alternative endpoint', when: embedsWith('ollama') },
                { id: 'VectFox_ollama_alt_endpoint_url', key: 'ollama_alt_endpoint_url', type: 'text', label: 'Ollama address', was: 'alternative endpoint url', placeholder: 'http://localhost:11434', when: s => embedsWith('ollama')(s) && s.ollama_use_alt_endpoint },
                { id: 'VectFox_vllm_use_alt_endpoint', key: 'vllm_use_alt_endpoint', type: 'switch', label: 'Use another vLLM address', hint: 'Instead of the one set in SillyTavern.', was: 'alternative endpoint', when: embedsWith('vllm') },
                { id: 'VectFox_vllm_alt_endpoint_url', key: 'vllm_alt_endpoint_url', type: 'text', label: 'vLLM address for embedding', was: 'alternative endpoint url', placeholder: 'http://localhost:8000', when: s => embedsWith('vllm')(s) && s.vllm_use_alt_endpoint },
                { id: 'VectFox_rate_limit_calls', key: 'rate_limit_calls', type: 'number', min: 0, label: 'Most calls per interval', hint: '0 is no limit.', was: 'api rate limiting max calls' },
                { id: 'VectFox_rate_limit_interval', key: 'rate_limit_interval', type: 'number', min: 1, label: 'Interval, in seconds', was: 'api rate limiting' },
                { id: 'VectFox_vector_group_embedding_call', key: 'vector_group_embedding_call', type: 'switch', label: 'Group embedding calls', hint: 'One call for many entries, which costs fewer calls. Off sends each entry by itself, so one that gets stuck doesn\'t hold up the rest.' },
                { id: 'VectFox_vector_hedge_enabled', key: 'vector_hedge_after_ms', type: 'switch', label: 'Retry slow embedding calls early', hint: 'After 20 seconds without an answer, sends the call again and uses whichever answers first. OpenRouter and vLLM only.', was: 'hedge' },
            ] },
            { name: 'Main AI model', rows: [
                { id: 'VectFox_summarize_provider', key: 'summarize_provider', type: 'select', label: 'Provider', hint: 'Reads your chat and writes the memories. Agent Mode and Auto-Reformat use it too, unless you pick another model there.', basic: true, was: 'main llm provider core', options: PROVIDERS },
                { id: 'VectFox_summarize_model', key: 'summarize_model', type: 'model', label: 'Model', hint: 'Type a model ID, or choose from the list.', basic: true, was: 'main llm model core', placeholder: 'anthropic/claude-haiku-5.5' },
                { id: 'VectFox_summarize_vllm_url', key: 'summarize_vllm_url', type: 'text', label: 'vLLM address', hint: 'Any server that works like OpenAI\'s.', basic: true, was: 'main llm vllm base url', placeholder: 'http://localhost:8000', when: s => s.summarize_provider === 'vllm' },
            ] },
            { name: 'Keys', rows: [
                { id: 'VectFox_openrouter_apikey', type: 'key', label: 'OpenRouter key', hint: 'Enter it once: every feature uses it. SillyTavern keeps it with its other keys.', basic: true, was: 'openrouter api key agent main llm embedding', when: uses('openrouter') },
                { id: 'VectFox_vllm_api_key', type: 'key', label: 'vLLM / custom key', hint: 'Enter it once: every feature uses it. Leave it empty if your server needs none.', basic: true, was: 'vllm api key agent main llm embedding', when: uses('vllm') },
                { id: 'VectFox_no_keys', type: 'note', hint: 'The models you use now need no key here.', basic: true, when: s => !uses('openrouter')(s) && !uses('vllm')(s) },
            ] },
        ],
    },
    {
        id: 'chat',
        name: 'Chat memories',
        about: 'How your chats become memories, and which ones come back.',
        sections: [
            { name: 'Auto-Sync', rows: [
                { id: 'VectFox_autosync_enabled', type: 'switch', label: 'Save memories as you chat', hint: 'For the open chat. Save its messages once with Add content first.', hintId: 'VectFox_autosync_hint', status: 'VectFox_autosync_status', basic: true, was: 'enable auto-sync' },
                { id: 'VectFox_eventbase_autosync_window_turns', key: 'eventbase_autosync_window_turns', type: 'range', min: 1, max: 20, step: 1, out: 'VectFox_eventbase_autosync_window_turns_val', label: 'Turns to wait before saving', hint: 'A turn is your message and the reply.', hintId: 'VectFox_autosync_window_hint', basic: true, was: 'auto-sync window' },
                { id: 'VectFox_vectorize_all', type: 'action', button: 'Save now', label: 'Save new messages now', hint: 'Saves what Auto-Sync hasn\'t saved yet.', was: 'sync chat action' },
            ] },
            { name: 'What gets saved', rows: [
                { id: 'VectFox_eventbase_min_importance_store', key: 'eventbase_min_importance_store', type: 'range', min: 1, max: 10, step: 1, out: 'VectFox_eventbase_min_importance_store_val', label: 'Lowest importance to save', hint: 'Less important events are thrown away.', was: 'min importance to store eventbase' },
                { id: 'VectFox_eventbase_max_events_per_window', key: 'eventbase_max_events_per_window', type: 'range', min: 1, max: 10, step: 1, out: 'VectFox_eventbase_max_events_per_window_val', label: 'Most events per AI call', hint: 'The AI saves fewer, or none, when little happens.', was: 'max events per window eventbase' },
                { id: 'VectFox_eventbase_temperature', key: 'eventbase_temperature', type: 'number', min: 0, max: 2, step: 0.05, label: 'Temperature', was: 'eventbase' },
                { id: 'VectFox_eventbase_max_tokens', key: 'eventbase_max_tokens', type: 'number', min: 256, max: 8192, step: 64, label: 'Longest AI reply, in tokens', was: 'max output tokens eventbase' },
                { id: 'VectFox_eventbase_timeout_ms', key: 'eventbase_timeout_ms', type: 'number', min: 5000, max: 300000, step: 1000, label: 'Time limit, in ms', was: 'timeout eventbase' },
                { id: 'VectFox_eventbase_disable_pipeline', key: 'eventbase_disable_pipeline', type: 'switch', label: 'Save one batch at a time', hint: 'Slower, but easier on slow storage.', was: 'serial extract insert pipeline eventbase' },
                { id: 'VectFox_eventbase_custom_prompt', key: 'eventbase_custom_prompt', type: 'area', rows: 12, label: 'Instructions for the AI', hint: 'Use {{text}} where the chat goes and {{maxCount}} for the most events. Empty uses the built-in instructions.', was: 'extraction prompt eventbase', buttons: [['VectFox_eventbase_prompt_reset', 'Use the built-in instructions']] },
            ] },
            { name: 'Which ones come back', rows: [
                { id: 'VectFox_eventbase_retrieval_top_k', key: 'eventbase_retrieval_top_k', type: 'range', min: 1, max: 32, step: 1, out: 'VectFox_eventbase_retrieval_top_k_val', label: 'Most events to add', was: 'retrieve top-k eventbase' },
                { id: 'VectFox_eventbase_retrieval_min_importance', key: 'eventbase_retrieval_min_importance', type: 'range', min: 1, max: 10, step: 1, out: 'VectFox_eventbase_retrieval_min_importance_val', label: 'Lowest importance to use', was: 'min importance for retrieval eventbase' },
                { id: 'VectFox_eventbase_min_similarity', key: 'eventbase_min_similarity', type: 'range', min: 0, max: 0.9, step: 0.01, out: 'VectFox_eventbase_min_similarity_val', label: 'Lowest similarity', hint: 'Events less like the current messages are left out. The right value depends on the embedding model, so it is set for you (auto) until you move it. Too high, and nothing comes back.', was: 'min similarity for retrieval eventbase relevance floor' },
                { id: 'VectFox_deduplication_depth', key: 'deduplication_depth', type: 'range', min: 0, max: 500, step: 2, out: 'VectFox_deduplication_depth_value', label: 'Skip events from the latest messages', hint: 'Your AI can still see these messages itself. Counted in messages; 0 skips none.', was: 'skip already-visible events core deduplication' },
                { id: 'VectFox_eventbase_dedup_window_gap', key: 'eventbase_dedup_window_gap', type: 'range', min: 0, max: 200, step: 1, out: 'VectFox_eventbase_dedup_window_gap_val', label: 'Treat close events as duplicates', hint: 'Similar events fewer messages apart than this count as one. 0 keeps them all.', was: 'dedup window gap core' },
                { id: 'VectFox_eventbase_anchor_boost', key: 'eventbase_anchor_boost', type: 'range', min: 0, max: 0.5, step: 0.05, out: 'VectFox_eventbase_anchor_boost_val', label: 'Boost for matching words', hint: 'Lifts old events whose keywords are in your last message. 0 is off.', was: 'anchor boost core' },
                { id: 'VectFox_eventbase_native_rerank', key: 'eventbase_native_rerank', type: 'switch', label: 'Let Qdrant do the ranking', hint: 'Needs Qdrant 1.13 or newer.', was: 'push eventbase re-rank to qdrant core', when: isQdrant },
            ] },
            { name: 'What ranks first', rows: [
                { id: 'VectFox_eventbase_rerank_w_cosine', key: 'eventbase_rerank_w_cosine', type: 'number', min: 0, max: 1, step: 0.05, label: 'Weight of meaning', hint: 'The four weights always add up to 1.', warning: ['VectFox_eventbase_cosine_plugin_warning', 'Not used now: Standard storage gives no similarity without the Similharity plugin. The other three share it.'], was: 're-rank weights cosine semantic eventbase', noReset: true },
                { id: 'VectFox_eventbase_rerank_w_importance', key: 'eventbase_rerank_w_importance', type: 'number', min: 0, max: 1, step: 0.05, label: 'Weight of importance', was: 're-rank weights eventbase', noReset: true },
                { id: 'VectFox_eventbase_rerank_w_persist', key: 'eventbase_rerank_w_persist', type: 'number', min: 0, max: 1, step: 0.05, label: 'Weight of lasting events', was: 're-rank weights persist bonus eventbase', noReset: true },
                { id: 'VectFox_eventbase_rerank_w_recency', key: 'eventbase_rerank_w_recency', type: 'number', min: 0, max: 1, step: 0.05, label: 'Weight of recent events', was: 're-rank weights recency decay eventbase', noReset: true },
                { id: 'VectFox_eventbase_reset_weights', type: 'action', button: 'Reset weights', label: 'Reset the four weights', was: 're-rank reset to defaults' },
            ] },
            { name: 'How they are written', rows: [
                { id: 'VectFox_eventbase_injection_format', key: 'eventbase_injection_format', type: 'select', label: 'Event format', hint: 'Compact is in story order and uses the fewest tokens.', was: 'injection format eventbase', options: { compact: 'Compact', densetext: 'Dense text', jsonarray: 'JSON', summaryonly: 'Summary only' } },
                { id: 'VectFox_eventbase_inject_last_n_enabled', key: 'eventbase_inject_last_n_enabled', type: 'switch', label: 'Always add recent events', hint: 'Besides the ones search finds. Auto-Sync then saves after every turn.', was: 'inject last n turn summary autosync' },
                { id: 'VectFox_eventbase_inject_last_n_count', key: 'eventbase_inject_last_n_count', type: 'range', min: 1, max: 30, step: 1, out: 'VectFox_eventbase_inject_last_n_count_val', label: 'Recent turns to add', was: 'last n turns to inject autosync', when: s => s.eventbase_inject_last_n_enabled },
            ] },
        ],
    },
    {
        id: 'lore',
        name: 'Lorebooks and documents',
        about: 'How lorebooks and documents are stored, and which entries come back.',
        sections: [
            { name: 'Lorebooks', rows: [
                { id: 'VectFox_enabled_world_info', type: 'switch', label: 'Find lorebook entries by meaning', hint: 'Relevant lore shows up even when its keywords aren\'t mentioned.', status: 'VectFox_wi_status', basic: true, was: 'enable semantic world info wi activation' },
                { id: 'VectFox_world_info_top_k', key: 'world_info_top_k', type: 'number', min: 1, max: 20, label: 'Most entries per lorebook', was: 'world info top-k', when: s => s.enabled_world_info },
                { id: 'VectFox_world_info_threshold', key: 'world_info_threshold', type: 'number', min: 0, max: 1, step: 0.01, label: 'Lowest score', was: 'world info score threshold', when: s => s.enabled_world_info },
                { id: 'VectFox_world_info_query_depth', key: 'world_info_query_depth', type: 'number', min: 1, max: 10, label: 'Messages to search with', was: 'world info query depth', when: s => s.enabled_world_info },
                { id: 'VectFox_world_info_max_tokens_inject', key: 'world_info_max_tokens_inject', type: 'number', min: 0, max: 32000, step: 100, label: 'Token limit', hint: 'For all lorebooks together. 0 is no limit.', was: 'world info max tokens', when: s => s.enabled_world_info },
                { id: 'VectFox_world_info_respect_entry_disable', key: 'world_info_respect_entry_disable', type: 'switch', label: 'Skip entries turned off in SillyTavern', was: 'world info disabled', when: s => s.enabled_world_info },
            ] },
            { name: 'Documents and other content', rows: [
                { id: 'VectFox_topk', key: 'top_k', type: 'number', min: 1, label: 'Most results per collection', was: 'top k chunkbase' },
                { id: 'VectFox_max_injected_chunks', key: 'max_injected_chunks', type: 'number', min: 0, label: 'Most entries per reply', hint: 'From all collections together. 0 is no limit.', was: 'max injected chunkbase chunks' },
                { id: 'VectFox_score_threshold', key: 'score_threshold', type: 'range', min: 0, max: 1, step: 0.01, out: 'VectFox_threshold_value', label: 'Lowest similarity', hint: 'Entries less like the current messages are left out.', was: 'similarity threshold chunkbase' },
            ] },
            { name: 'Storing', rows: [
                { id: 'VectFox_text_cleaning', type: 'action', button: 'Edit rules', label: 'Text cleaning', hint: 'Rules that remove formatting before text is saved.', basic: true, was: 'action' },
                { id: 'VectFox_document_glossary_injection', key: 'document_glossary_injection', type: 'switch', label: 'Explain short names', hint: 'Finds "Full Name (ABC)" in a document and adds it to entries that only say ABC.', was: 'acronym glossary injection chunkbase' },
                { id: 'VectFox_insert_batch_size', key: 'insert_batch_size', type: 'range', min: 10, max: 100, step: 2, out: 'VectFox_insert_batch_size_value', label: 'Entries saved per batch', was: 'insert batch size chunkbase' },
            ] },
            { name: 'Auto-Reformat', about: 'An AI rewrites a long text as clean entries, and you check them before they are saved. Turn it on in Add content.', rows: [
                { id: 'VectFox_reformat_provider', key: 'reformat_provider', type: 'select', label: 'Provider', basic: true, was: 'auto-reformat llm chunkbase', options: SAME_AS_MAIN },
                { id: 'VectFox_reformat_model', key: 'reformat_model', type: 'text', label: 'Model', was: 'auto-reformat llm chunkbase', placeholder: 'Same as main AI model' },
                { id: 'VectFox_reformat_vllm_url', key: 'reformat_vllm_url', type: 'text', label: 'vLLM address', was: 'auto-reformat base url', placeholder: 'Same as main AI model', when: s => s.reformat_provider === 'vllm' },
                { id: 'VectFox_reformat_reasoning_effort', key: 'reformat_reasoning_effort', type: 'select', label: 'Thinking', hint: 'More thinking takes longer, and small models don\'t always do better with it.', was: 'auto-reformat reasoning effort', options: { '': 'Model default', low: 'Low', medium: 'Medium', high: 'High' } },
                { id: 'VectFox_reformat_ledger_detail', key: 'reformat_ledger_detail', type: 'select', label: 'Earlier entries the AI sees', hint: 'Names and text repeats less and suits Claude Haiku 5.5 and stronger. Small models, such as Gemini 3.5 Flash Lite, skip fewer details with names only.', was: 'auto-reformat ledger', options: { full: 'Names and text', names: 'Names only' } },
                { id: 'VectFox_reformat_batch_chars', key: 'reformat_batch_chars', type: 'range', min: 2000, max: 16000, step: 500, out: 'VectFox_reformat_batch_chars_val', label: 'Characters per AI call', hint: 'Lower it if the AI cuts off dense parts.', was: 'auto-reformat batch size' },
                { id: 'VectFox_reformat_max_output_tokens', key: 'reformat_max_output_tokens', type: 'range', min: 2000, max: 32000, step: 1000, out: 'VectFox_reformat_max_output_tokens_val', label: 'Longest AI reply, in tokens', hint: 'Raise it first when a reply gets cut off.', was: 'auto-reformat max output tokens' },
                { id: 'VectFox_reformat_max_body_chars', key: 'reformat_max_body_chars', type: 'range', min: 500, max: 6000, step: 250, out: 'VectFox_reformat_max_body_chars_val', label: 'Largest entry, in characters', hint: 'Longer ones are stored in parts, and put back together when one is found.', was: 'auto-reformat max entry size' },
                { id: 'VectFox_reformat_name_fuzzy_threshold', key: 'reformat_name_fuzzy_threshold', type: 'range', min: 0.5, max: 1, step: 0.05, out: 'VectFox_reformat_name_fuzzy_threshold_val', label: 'Made-up name check', hint: 'Higher marks more entries as possibly made up.', was: 'auto-reformat hallucination guard sensitivity' },
                { id: 'VectFox_reformat_timeout_ms', key: 'reformat_timeout_ms', type: 'number', min: 10000, step: 1000, label: 'Time limit, in ms', was: 'auto-reformat timeout' },
                { id: 'VectFox_reformat_enable_planning_pass', key: 'reformat_enable_planning_pass', type: 'switch', label: 'Plan the entries first', was: 'auto-reformat entry planning pass' },
                { id: 'VectFox_reformat_enable_polish_pass', key: 'reformat_enable_polish_pass', type: 'switch', label: 'Tidy entries written over several calls', was: 'auto-reformat multi-batch entry polish pass' },
                { id: 'VectFox_reformat_concurrency', key: 'reformat_concurrency', type: 'range', min: 1, max: 6, step: 1, out: 'VectFox_reformat_concurrency_val', label: 'Tidying calls at once', was: 'auto-reformat parallel polish calls', when: s => s.reformat_enable_polish_pass !== false },
                { id: 'VectFox_reformat_enable_repair_pass', key: 'reformat_enable_repair_pass', type: 'switch', label: 'Check that nothing was missed', hint: 'Only reports it. It changes no entries.', was: 'auto-reformat coverage check repair' },
                { id: 'VectFox_reformat_custom_prompt', key: 'reformat_custom_prompt', type: 'area', rows: 4, label: 'Instructions for the AI', hint: 'Empty uses the built-in instructions.', was: 'auto-reformat custom extraction prompt', placeholder: 'Must ask for a JSON array of objects with entry_type, name, aliases, affiliation, relationships ([{target, type}]), keywords, hidden (true/false) and body. Put {{text}} where the source goes and {{notes}} where per-batch notes go (both are added if missing).' },
            ] },
        ],
    },
    {
        id: 'search',
        name: 'Search',
        about: 'How VectFox looks for what matters to the next reply.',
        sections: [
            { rows: [
                { id: 'VectFox_query_depth', key: 'query', type: 'range', min: 1, max: 20, step: 1, out: 'VectFox_query_depth_value', label: 'Messages to search with', hint: 'How many of the latest messages VectFox looks at.', basic: true, was: 'query depth core retrieval' },
                { id: 'VectFox_min_chat_length', key: 'min_chat_length', type: 'number', min: 0, max: 100, step: 1, label: 'Start after this many messages', hint: '0 starts right away.', was: 'minimum messages before injection core' },
            ] },
            { name: 'Keywords', rows: [
                { id: 'VectFox_custom_stopwords', key: 'custom_stopwords', type: 'area', rows: 2, label: 'Words to ignore', hint: 'Separate them with commas. You can use {{char}} and {{user}}.', was: 'custom stopwords core keyword extraction', placeholder: '{{char}}, {{user}}, character, scene' },
                { id: 'VectFox_native_hybrid', type: 'note', hint: 'Qdrant matches keywords itself, so there is nothing more to set here.', was: 'hybrid bm25', when: usesNativeHybrid },
                { id: 'VectFox_keyword_scoring_method', key: 'keyword_scoring_method', type: 'select', label: 'Method', hint: 'Hybrid looks at more entries. BM25 only sorts the best ones again.', was: 'keyword scoring method core hybrid search', options: { hybrid: 'Hybrid', bm25: 'BM25' }, when: s => !usesNativeHybrid(s) },
                { id: 'VectFox_hybrid_fusion_method', key: 'hybrid_fusion_method', type: 'select', label: 'How results are combined', was: 'fusion method core hybrid', options: { rrf: 'By rank (RRF)', weighted: 'By weight' }, when: isHybrid },
                { id: 'VectFox_hybrid_rrf_k', key: 'hybrid_rrf_k', type: 'range', min: 1, max: 100, step: 1, out: 'VectFox_hybrid_rrf_k_value', label: 'Rank constant (k)', hint: '60 is usual. Lower favours the very best results more.', was: 'rrf k constant core hybrid', when: s => isHybrid(s) && !isWeighted(s) },
                { id: 'VectFox_hybrid_vector_weight', key: 'hybrid_vector_weight', type: 'range', min: 0, max: 1, step: 0.1, out: 'VectFox_hybrid_vector_weight_value', label: 'Weight of meaning', was: 'vector weight core hybrid', when: isWeighted },
                { id: 'VectFox_hybrid_text_weight', key: 'hybrid_text_weight', type: 'range', min: 0, max: 1, step: 0.1, out: 'VectFox_hybrid_text_weight_value', label: 'Weight of keywords', was: 'text weight core hybrid', when: isWeighted },
                { id: 'VectFox_hybrid_keyword_level', key: 'hybrid_keyword_level', type: 'select', label: 'Keywords per search', was: 'query keyword budget chunkbase', options: { minimal: '30', balance: '50', maximum: '70' }, when: isBm25 },
                { id: 'VectFox_bm25_k1', key: 'bm25_k1', type: 'range', min: 0.5, max: 3, step: 0.1, out: 'VectFox_bm25_k1_value', label: 'BM25 word frequency (k1)', hint: '1.2 to 2 is usual.', was: 'tf saturation core', when: s => !usesNativeHybrid(s) },
                { id: 'VectFox_bm25_b', key: 'bm25_b', type: 'range', min: 0, max: 1, step: 0.05, out: 'VectFox_bm25_b_value', label: 'BM25 length balance (b)', hint: '0.75 is usual.', was: 'length norm core', when: s => !usesNativeHybrid(s) },
                { id: 'VectFox_bm25_use_corpus_idf', key: 'bm25_use_corpus_idf', type: 'switch', label: 'Weigh words by the whole collection', hint: 'Rare words count for more. Turn it off if your computer slows down.', was: 'corpus-wide idf bm25 core', when: s => !usesNativeHybrid(s) },
            ] },
            { name: 'Agent Mode', rows: [
                { id: 'VectFox_agentic_retrieval_enabled', key: 'agentic_retrieval_enabled', type: 'switch', label: 'Let an AI plan the search', hint: 'Helps with vague questions. Adds an AI call, and needs Qdrant.', basic: true, was: 'enable agentmode agentic retrieval' },
                { id: 'VectFox_agentic_provider', key: 'agentic_retrieval_provider', type: 'select', label: 'Provider', was: 'agentmode llm', options: SAME_AS_MAIN, when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_model', key: 'agentic_retrieval_model', type: 'text', label: 'Model', hint: 'A small, cheap one is enough.', was: 'agentmode llm', placeholder: 'Same as main AI model', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_vllm_url', key: 'agentic_retrieval_vllm_url', type: 'text', label: 'vLLM address', was: 'agentmode base url', placeholder: 'Same as main AI model', when: s => s.agentic_retrieval_enabled && s.agentic_retrieval_provider === 'vllm' },
                { id: 'VectFox_agentic_chat_depth', key: 'agentic_retrieval_chat_depth', type: 'range', min: 1, max: 10, step: 1, out: 'VectFox_agentic_chat_depth_val', label: 'Chat turns it can read', was: 'agentmode past chat turns sent to planner', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_candidates', key: 'agentic_retrieval_candidates_to_show', type: 'range', min: 5, max: 20, step: 1, out: 'VectFox_agentic_candidates_val', label: 'Found events it can read', was: 'agentmode candidates shown to planner', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_max_queries', key: 'agentic_retrieval_max_queries', type: 'range', min: 1, max: 4, step: 1, out: 'VectFox_agentic_max_queries_val', label: 'Most searches it can plan', was: 'agentmode max planner queries', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_timeout', key: 'agentic_retrieval_timeout_ms', type: 'number', min: 1000, max: 60000, step: 1000, label: 'Time limit, in ms', hint: 'When it runs out, the normal search is used.', was: 'agentmode planner llm timeout', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_filters_enabled', key: 'agentic_filters_enabled', type: 'switch', label: 'Let it filter results', hint: 'By character, place, topic or importance.', was: 'agentmode apply planner filters', when: s => s.agentic_retrieval_enabled },
                { id: 'VectFox_agentic_gate_enabled', key: 'agentic_gate_enabled', type: 'switch', label: 'Skip it on short replies', hint: 'Only when the normal search already found enough. Questions always use it.', was: 'agentmode smart turn gate', when: s => s.agentic_retrieval_enabled },
            ] },
        ],
    },
    {
        id: 'look',
        name: 'Look and alerts',
        about: 'How VectFox looks, and when it tells you something.',
        sections: [
            { rows: [
                { id: 'ui_theme', key: 'ui_theme', type: 'choice', label: 'Look', hint: 'Match SillyTavern uses the colours and font of your theme.', basic: true, was: 'theme appearance', options: THEMES },
                { id: 'ui_motion', key: 'ui_motion', type: 'choice', label: 'Motion', hint: 'Reduced keeps short fades. Off keeps everything still.', basic: true, was: 'animation appearance', options: MOTIONS },
            ] },
            { name: 'Tell me when', rows: [
                { id: 'VectFox_autosync_popup', key: 'eventbase_autosync_popup', type: 'switch', label: 'Auto-Sync is saving', basic: true, was: 'popup notification' },
                { id: 'VectFox_retrieval_popup_on_start', key: 'retrieval_popup_on_start', type: 'switch', label: 'A search starts', was: 'popup retrieval notification' },
                { id: 'VectFox_retrieval_popup_on_result', key: 'retrieval_popup_on_result', type: 'switch', label: 'Memories are found', hint: 'And how many.', basic: true, was: 'popup retrieved result count notification' },
                { id: 'VectFox_world_info_retrieval_popup', key: 'world_info_retrieval_popup', type: 'switch', label: 'Lorebook entries are found', was: 'popup world info notification' },
                { id: 'VectFox_autosync_show_progress_modal', key: 'autosync_show_progress_modal', type: 'switch', label: 'Show full progress during Auto-Sync', was: 'progress modal popup' },
            ] },
        ],
    },
    {
        id: 'maintenance',
        name: 'Maintenance',
        about: 'Check that things work, and fix them when they don\'t.',
        sections: [
            { name: 'Check', rows: [
                { id: 'VectFox_run_diagnostics', type: 'action', button: 'Run a check', label: 'Diagnostics', hint: 'Checks your storage, models and settings.', basic: true, was: 'action' },
                { id: 'VectFox_health_indicator', type: 'action', button: 'Details', label: 'Storage status', status: 'VectFox_health_status', basic: true, was: 'backend health' },
                { id: 'VectFox_search_debug', type: 'action', button: 'Open', label: 'Last search', hint: 'Why each lorebook entry or document entry was used or not.', basic: true, was: 'action debug' },
                { id: 'VectFox_view_results', type: 'action', button: 'Open', label: 'Test a search', was: 'action debug query' },
                { id: 'VectFox_reopen_progress', type: 'action', button: 'Show', label: 'Progress of the current run', was: 'action' },
            ] },
            { name: 'Clean up', rows: [
                { id: 'VectFox_cleanup_corrupted', type: 'action', button: 'Clean up', label: 'Remove damaged collections', hint: 'Can\'t be undone.', was: 'cleanup corrupted action' },
                { id: 'VectFox_purge', type: 'action', button: 'Delete everything', label: 'Delete all memories and settings', hint: 'Every collection, not only this chat\'s. Asks first, and can\'t be undone.', was: 'purge action' },
            ] },
            { name: 'Test lorebook search', about: 'Results go to the browser console.', rows: [
                { id: 'VectFox_wi_test_input', type: 'area', rows: 3, label: 'Messages to test with', hint: 'One on each line.', was: 'semantic world info wi test debug', buttons: [['VectFox_wi_test_btn', 'Test'], ['VectFox_wi_apply_first', 'Use the first result'], ['VectFox_wi_dump_registry', 'List collections']] },
            ] },
            { name: 'Logs', about: 'What VectFox writes to the browser console.', rows: [
                { id: 'VectFox_debug_verbosity', key: 'debug_verbosity', type: 'select', label: 'Detail', hint: 'Errors and warnings are always written.', was: 'console verbosity debug', options: { off: 'Off', lifecycle: 'Main events', verbose: 'Every batch', trace: 'Everything' } },
                { id: 'VectFox_injection_debug_logging', key: 'debug_domain.injection', type: 'switch', label: 'What is added to the prompt', was: 'debug injection logging' },
                { id: 'VectFox_debug_domain_raw_llm', key: 'debug_domain.raw_llm', type: 'switch', label: 'Raw AI replies', hint: 'Writes a lot.', was: 'debug raw llm reply deep-dive' },
                { id: 'VectFox_eventbase_debug_qdrant_backend', key: 'debug_domain.qdrant', type: 'switch', label: 'Qdrant searches', was: 'debug qdrant backend' },
                { id: 'VectFox_agentic_debug', key: 'debug_domain.agent', type: 'switch', label: 'Agent Mode', was: 'debug agentmode' },
            ] },
        ],
    },
];
