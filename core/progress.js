/**
 * Progress reporting for long runs. The panel itself is ui/progress-tracker.js,
 * which registers here when it loads; without it, reports go nowhere.
 */

let display = null;

/** @param {object|null} progressDisplay Object with the methods of `progressTracker` */
export function setProgressDisplay(progressDisplay) {
    display = progressDisplay;
}

export const progressTracker = {
    show: (operation, totalItems, itemLabel) => display?.show(operation, totalItems, itemLabel),
    updateProgress: (processedItems, status) => display?.updateProgress(processedItems, status),
    updateChunks: totalChunks => display?.updateChunks(totalChunks),
    updateEmbeddingProgress: (embeddedChunks, totalChunks) => display?.updateEmbeddingProgress(embeddedChunks, totalChunks),
    updateCurrentItem: text => display?.updateCurrentItem(text),
    addError: error => display?.addError(error),
    complete: (success, message) => display?.complete(success, message),
    setCancelHandler: handler => display?.setCancelHandler(handler),
    clearCancelHandler: () => display?.clearCancelHandler(),
};
