import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../../../extensions.js', () => ({ extension_settings: { vectfox: {} } }));

import { progressTracker, setProgressDisplay } from '../core/progress.js';
import { progressTracker as panel } from '../ui/progress-tracker.js';

describe('progress reporting', () => {
    afterEach(() => setProgressDisplay(null));

    it('goes nowhere without a panel', () => {
        setProgressDisplay(null);
        for (const report of Object.values(progressTracker)) expect(() => report()).not.toThrow();
    });

    it('reaches the panel with every argument', () => {
        for (const [name, report] of Object.entries(progressTracker)) {
            expect(typeof panel[name], name).toBe('function');
            const method = vi.fn();
            setProgressDisplay({ [name]: method });
            const args = ['a', 'b', 'c'].slice(0, report.length);
            report(...args);
            expect(method).toHaveBeenCalledWith(...args);
        }
    });
});
