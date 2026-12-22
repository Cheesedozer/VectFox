/**
 * ============================================================================
 * VectFox PROGRESS TRACKER
 * ============================================================================
 * Real-time progress panel for vectorization operations
 * Shows detailed status, progress bars, and live updates
 *
 * @author VectFox
 * ============================================================================
 */

import { log } from '../core/log.js';
import { setProgressDisplay } from '../core/progress.js';
import { applyAppearance } from './console/appearance.js';

/** For the Archive's 3D map: a long run started or ended. */
const announce = (running, success = false) => document.dispatchEvent(new CustomEvent('vectfox:progress', { detail: { running, success } }));

/**
 * Progress Tracker - Manages progress panel UI
 */
export class ProgressTracker {
    constructor() {
        this.panel = null;
        this.isVisible = false;
        this.currentOperation = null;
        this.timeIntervalId = null;
        this.isComplete = false;
        this.isCancelling = false;
        this.cancelHandler = null;
        // PERF: Cache DOM element references to avoid repeated getElementById calls
        this.elements = null;
        this.stats = {
            totalItems: 0,
            processedItems: 0,
            currentBatch: 0,
            totalBatches: 0,
            totalChunks: 0,
            embeddedChunks: 0,
            totalChunksToEmbed: 0,
            startTime: null,
            lastBatchTime: null,
            lastBatchSize: 0,
            lastBatchStartTime: null,
            errors: [],
        };
    }

    /**
     * Show progress panel
     * @param {string} operation - Operation name (e.g., "Vectorizing Chat", "Purging Index")
     * @param {number} totalItems - Total number of items to process
     * @param {string} itemLabel - Label for items (e.g., "Messages", "Steps", "Entries")
     */
    show(operation, totalItems = 0, itemLabel = 'Progress') {
        this.currentOperation = operation;
        this.isComplete = false;
        this.completedSuccess = false;
        this.isCancelling = false;
        announce(true);
        this.stats = {
            totalItems: totalItems,
            processedItems: 0,
            currentBatch: 0,
            totalBatches: 0,
            totalChunks: 0,
            embeddedChunks: 0,
            totalChunksToEmbed: 0,
            startTime: Date.now(),
            lastBatchTime: null,
            lastBatchSize: 0,
            lastBatchStartTime: Date.now(),
            errors: [],
        };

        if (!this.panel) {
            this.createPanel();
        }

        // Set the item label using cached element
        if (this.elements?.statLabel) {
            this.elements.statLabel.textContent = itemLabel;
        }

        // Start/restart time updater
        this.startTimeUpdater();

        this.updateDisplay();
        this.panel.style.display = '';
        this.isVisible = true;

        // Reflect current cancel capability whenever panel is shown.
        this.refreshCancelButton();
    }

    /**
     * Hide progress panel
     */
    hide() {
        if (this.panel) {
            this.panel.style.display = 'none';
        }
        this.isVisible = false;
        this.currentOperation = null;
        this.isCancelling = false;
        // Do NOT clear cancelHandler here — an operation may still be running.
        // clearCancelHandler() is called by complete() when the operation finishes.
        this.refreshCancelButton();
    }

    /**
     * Set cancellation callback for the current operation.
     * @param {Function|null} handler - Callback invoked when user clicks Stop
     */
    setCancelHandler(handler) {
        this.cancelHandler = typeof handler === 'function' ? handler : null;
        this.refreshCancelButton();
    }

    /**
     * Clear cancellation callback.
     */
    clearCancelHandler() {
        this.cancelHandler = null;
        this.refreshCancelButton();
    }

    /**
     * Trigger cancellation for the active operation.
     */
    requestCancel() {
        if (!this.cancelHandler || this.isComplete || this.isCancelling) return;
        this.isCancelling = true;
        this.updateDisplay('Stopping…');

        try {
            this.cancelHandler();
        } catch (error) {
            this.addError(`Stop failed: ${error?.message || error}`);
            this.isCancelling = false;
        }

        this.refreshCancelButton();
    }

    /**
     * Show/hide and enable/disable the Stop button based on operation state.
     */
    refreshCancelButton() {
        const stopBtn = this.elements?.stopBtn;
        if (!stopBtn) return;

        const canStop = !!this.cancelHandler && this.isVisible && !this.isComplete;
        stopBtn.hidden = !canStop;
        stopBtn.disabled = !canStop || this.isCancelling;
        stopBtn.textContent = this.isCancelling ? 'Stopping…' : 'Stop';
    }

    /**
     * Update progress
     * @param {number} processedItems - Number of items processed so far
     * @param {string} status - Current status message
     */
    updateProgress(processedItems, status = '') {
        this.stats.processedItems = processedItems;
        this.updateDisplay(status);
    }

    /**
     * Update batch progress
     * @param {number} currentBatch - Current batch number
     * @param {number} totalBatches - Total number of batches
     */
    updateBatch(currentBatch, totalBatches) {
        this.stats.currentBatch = currentBatch;
        this.stats.totalBatches = totalBatches;
        this.updateDisplay();
    }

    /**
     * Update chunk count (for showing message → chunk splitting)
     * @param {number} totalChunks - Total chunks created from messages
     */
    updateChunks(totalChunks) {
        this.stats.totalChunks = totalChunks;
        this.updateDisplay();
    }

    /**
     * Update embedding progress (for showing embedded/remaining chunks)
     * @param {number} embeddedChunks - Number of chunks embedded so far
     * @param {number} totalChunksToEmbed - Total chunks to embed
     */
    updateEmbeddingProgress(embeddedChunks, totalChunksToEmbed) {
        log.verbose(`[ProgressTracker] updateEmbeddingProgress: ${embeddedChunks}/${totalChunksToEmbed}`);

        // Track batch timing for speed calculation
        const previousEmbedded = this.stats.embeddedChunks || 0;
        const batchSize = embeddedChunks - previousEmbedded;
        
        if (batchSize > 0 && this.stats.lastBatchStartTime) {
            const now = Date.now();
            this.stats.lastBatchTime = now - this.stats.lastBatchStartTime;
            this.stats.lastBatchSize = batchSize;
            this.stats.lastBatchStartTime = now; // Reset for next batch
            log.verbose(`[ProgressTracker] Batch completed: ${batchSize} chunks in ${this.stats.lastBatchTime}ms`);
        }
        
        this.stats.embeddedChunks = embeddedChunks;
        this.stats.totalChunksToEmbed = totalChunksToEmbed;
        this.updateDisplay();
    }

    /**
     * Update current item being processed (e.g., "Message 3, Chunk 2/5")
        this.stats.embeddedChunks = embeddedChunks;
        this.stats.totalChunksToEmbed = totalChunksToEmbed;
        this.updateDisplay();
    }

    /**
     * Update current item being processed (e.g., "Message 3, Chunk 2/5")
     * @param {string} text - Current item description
     */
    updateCurrentItem(text) {
        // PERF: Use cached element references
        const el = this.elements?.current;
        const textEl = this.elements?.currentText;
        if (el && textEl) {
            if (text) {
                textEl.textContent = text;
                el.hidden = false;
            } else {
                el.hidden = true;
            }
        }
    }

    /**
     * Add error to tracker
     * @param {string} error - Error message
     */
    addError(error) {
        this.stats.errors.push({
            message: error,
            timestamp: Date.now(),
        });
        this.updateDisplay();
    }

    /**
     * Complete operation
     * @param {boolean} success - Whether operation succeeded
     * @param {string} message - Completion message
     */
    complete(success, message = '') {
        this.isComplete = true;
        this.completedSuccess = success;
        this.isCancelling = false;
        announce(false, success);
        this.clearCancelHandler();

        // Stop the time updater
        if (this.timeIntervalId) {
            clearInterval(this.timeIntervalId);
            this.timeIntervalId = null;
        }

        const duration = Date.now() - this.stats.startTime;
        const seconds = (duration / 1000).toFixed(1);

        const completionMessage = `${message || (success ? 'Done' : 'Failed')} (${seconds}s)`;

        this.updateDisplay(completionMessage);

        // Don't auto-hide - let user close manually
    }

    /**
     * Reopen the progress panel if it was previously created.
     * @returns {boolean} true if the panel was reopened
     */
    reopen() {
        if (!this.panel) return false;
        this.panel.style.display = '';
        this.isVisible = true;
        this.refreshCancelButton();
        return true;
    }

    /**
     * Create progress panel HTML
     */
    createPanel() {
        const stat = (id, label, value, labelId = '') => `<div><dt${labelId ? ` id="${labelId}"` : ''}>${label}</dt><dd id="${id}">${value}</dd></div>`;
        const panelHTML = `
            <div id="VectFox_progress_panel" class="vf-ui vf-progress" data-vf-place="add" style="display:none">
                <section class="vf-panel" role="region" aria-labelledby="VectFox_progress_title">
                    <header>
                        <h3 id="VectFox_progress_title">Progress</h3>
                        <button type="button" class="vf-btn" id="VectFox_progress_stop" hidden>Stop</button>
                        <button type="button" class="vf-btn" id="VectFox_progress_close">Hide</button>
                    </header>
                    <p><span id="VectFox_progress_status">Starting…</span> <b id="VectFox_progress_percent">0%</b></p>
                    <div class="vf-bar"><i id="VectFox_progress_bar"></i></div>
                    <p class="vf-note" id="VectFox_progress_current" hidden><span id="VectFox_progress_current_text"></span></p>
                    <dl class="vf-stats">
                        ${stat('VectFox_progress_processed', 'Progress', '0 / 0', 'VectFox_progress_stat_label')}
                        ${stat('VectFox_progress_chunks', 'Stored', '0')}
                        ${stat('VectFox_progress_time', 'Time', '0.0s')}
                        ${stat('VectFox_progress_speed', 'Speed', '0/s')}
                    </dl>
                    <div id="VectFox_progress_errors" role="alert" hidden><b>Problems</b><ul id="VectFox_progress_errors_list"></ul></div>
                </section>
            </div>`;

        // Remove any stale element left over from a previous session/hot-reload
        document.getElementById('VectFox_progress_panel')?.remove();

        // Insert panel into DOM
        const container = document.createElement('div');
        container.innerHTML = panelHTML.trim();
        document.body.appendChild(container.firstElementChild);

        this.panel = document.getElementById('VectFox_progress_panel');
        applyAppearance();
        // Both hosts close their panels when either of these reaches the page.
        for (const type of ['mousedown', 'touchstart']) this.panel.addEventListener(type, event => event.stopPropagation(), { passive: true });

        // PERF: Cache all DOM element references to avoid repeated getElementById calls
        this.elements = {
            title: document.getElementById('VectFox_progress_title'),
            status: document.getElementById('VectFox_progress_status'),
            percent: document.getElementById('VectFox_progress_percent'),
            bar: document.getElementById('VectFox_progress_bar'),
            processed: document.getElementById('VectFox_progress_processed'),
            chunks: document.getElementById('VectFox_progress_chunks'),
            time: document.getElementById('VectFox_progress_time'),
            speed: document.getElementById('VectFox_progress_speed'),
            current: document.getElementById('VectFox_progress_current'),
            currentText: document.getElementById('VectFox_progress_current_text'),
            statLabel: document.getElementById('VectFox_progress_stat_label'),
            errors: document.getElementById('VectFox_progress_errors'),
            errorsList: document.getElementById('VectFox_progress_errors_list'),
            stopBtn: document.getElementById('VectFox_progress_stop'),
            closeBtn: document.getElementById('VectFox_progress_close'),
        };

        if (this.elements.stopBtn) {
            this.elements.stopBtn.addEventListener('click', () => this.requestCancel());
        }

        // Bind close button
        this.elements.closeBtn.addEventListener('click', () => {
            this.hide();
        });

        // Start time update interval
        this.startTimeUpdater();
    }

    /**
     * Update display with current stats
     * @param {string} statusOverride - Override status message
     */
    updateDisplay(statusOverride = '') {
        if (!this.panel || !this.isVisible || !this.elements) return;

        // Calculate progress percentage
        // Prioritize embedding progress if available, otherwise use processed items
        let percent = 0;
        if (this.isComplete && this.completedSuccess) {
            percent = 100;
        } else if (this.stats.totalChunksToEmbed > 0 && this.stats.embeddedChunks >= 0) {
            percent = Math.round((this.stats.embeddedChunks / this.stats.totalChunksToEmbed) * 100);
            log.trace(`[ProgressTracker] Progress bar: ${this.stats.embeddedChunks}/${this.stats.totalChunksToEmbed} = ${percent}%`);
        } else if (this.stats.totalItems > 0) {
            percent = Math.round((this.stats.processedItems / this.stats.totalItems) * 100);
        }

        // PERF: Use cached element references instead of repeated getElementById calls
        const els = this.elements;

        // Update title
        if (els.title) els.title.textContent = this.currentOperation || 'VectFox Progress';

        // Update status
        const status = statusOverride || this.generateStatusMessage();
        if (els.status) els.status.textContent = status;

        this.panel.classList.toggle('vf-done', this.isComplete && this.completedSuccess);
        this.panel.classList.toggle('vf-failed', this.isComplete && !this.completedSuccess);
        // Update progress bar
        if (els.percent) els.percent.textContent = `${percent}%`;
        if (els.bar) els.bar.style.width = `${percent}%`;

        // Update stats
        if (els.processed) {
            els.processed.textContent = `${this.stats.processedItems} / ${this.stats.totalItems}`;
        }

        // Show chunks - with embedding progress if available
        if (els.chunks) {
            if (this.stats.totalChunksToEmbed > 0) {
                // Show embedding progress: "45/100 (55 left)"
                const remaining = this.stats.totalChunksToEmbed - this.stats.embeddedChunks;
                const displayText = `${this.stats.embeddedChunks}/${this.stats.totalChunksToEmbed} (${remaining} left)`;
                log.trace(`[ProgressTracker] Updating chunks display with embedding progress: "${displayText}"`);
                els.chunks.textContent = displayText;
            } else if (this.stats.totalChunks > this.stats.processedItems && this.stats.processedItems > 0) {
                // Messages are being split into multiple chunks
                const avgChunks = (this.stats.totalChunks / this.stats.processedItems).toFixed(1);
                els.chunks.textContent = `${this.stats.totalChunks} (~${avgChunks}/msg)`;
            } else {
                els.chunks.textContent = `${this.stats.totalChunks}`;
            }
        }

        // Calculate speed based on last batch timing (more accurate for streaming).
        // Guard against tiny `lastBatchTime` values caused by back-to-back progress
        // callbacks (e.g. when a queued insert flushes microseconds after the
        // previous one). Those produce display spikes like "2000/s" for one tick.
        // Anything faster than 100ms isn't real work — fall back to cumulative
        // average for that tick.
        const MIN_BATCH_TIME_MS = 100;
        let speed = '0.0';
        if (this.stats.lastBatchTime >= MIN_BATCH_TIME_MS && this.stats.lastBatchSize > 0) {
            // Use last batch performance for real-time speed
            const batchSpeed = (this.stats.lastBatchSize / (this.stats.lastBatchTime / 1000)).toFixed(1);
            speed = batchSpeed;
        } else if (this.stats.embeddedChunks > 0 && this.stats.startTime) {
            // Fallback to average speed (also used for queue-flush artifact ticks)
            const elapsed = (Date.now() - this.stats.startTime) / 1000;
            speed = elapsed > 0 ? (this.stats.embeddedChunks / elapsed).toFixed(1) : '0.0';
        }
        if (els.speed) els.speed.textContent = `${speed}/s`;

        // Show/hide errors
        if (this.stats.errors.length > 0) {
            this.updateErrorsList();
            if (els.errors) els.errors.hidden = false;
        } else {
            if (els.errors) els.errors.hidden = true;
        }
    }

    /**
     * Generate status message based on current state
     */
    generateStatusMessage() {
        if (this.stats.processedItems === 0) {
            return 'Starting…';
        } else if (this.stats.totalChunksToEmbed > 0 && this.stats.embeddedChunks >= 0) {
            // Streaming approach: embedding and writing happen together
            const progressPercent = (this.stats.embeddedChunks / this.stats.totalChunksToEmbed) * 100;
            if (this.isCancelling) {
                return 'Stopping…';
            }
            if (progressPercent < 100) {
                return 'Storing entries…';
            } else {
                return 'Finishing…';
            }
        } else if (this.stats.processedItems >= this.stats.totalItems) {
            return 'Finishing…';
        } else if (this.stats.totalBatches > 0) {
            return `Part ${this.stats.currentBatch} of ${this.stats.totalBatches}`;
        } else {
            return 'Working…';
        }
    }

    /**
     * Update errors list display
     */
    updateErrorsList() {
        // PERF: Use cached element reference
        const errorsList = this.elements?.errorsList;
        if (errorsList) {
            errorsList.replaceChildren(...this.stats.errors.map(({ message }) => Object.assign(document.createElement('li'), { textContent: message })));
        }
    }

    /**
     * Start interval to update elapsed time
     */
    startTimeUpdater() {
        // Clear any existing interval first
        if (this.timeIntervalId) {
            clearInterval(this.timeIntervalId);
        }

        this.timeIntervalId = setInterval(() => {
            // Only update if visible, not complete, and has start time
            if (this.isVisible && !this.isComplete && this.stats.startTime) {
                const elapsed = ((Date.now() - this.stats.startTime) / 1000).toFixed(1);
                // PERF: Use cached element reference
                if (this.elements?.time) {
                    this.elements.time.textContent = `${elapsed}s`;
                }
            }
        }, 100);
    }
}

// Export singleton instance
export const progressTracker = new ProgressTracker();
setProgressDisplay(progressTracker);
