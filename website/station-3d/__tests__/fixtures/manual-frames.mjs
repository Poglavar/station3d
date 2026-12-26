// Test-owned frames for code that schedules through frame-chunk queues, so a
// "nothing was delivered" check runs a counted number of frames instead of
// sleeping for a guessed number of milliseconds.
//
// Frame-chunk queues flush through requestAnimationFrame / requestIdleCallback
// when those globals exist, and through a 0 ms timer otherwise. Owning both
// makes delivery deterministic and independent of how loaded the machine is.
// Install before creating whatever owns the queues (a shared tile session):
// a queue picks its scheduler when it schedules.

import assert from 'node:assert/strict';
import {
    noteFrameChunkObserver,
    resetFrameChunkObserver,
} from '../../core/frame-chunk-queue.js';

// Two seconds of 60 Hz frames: far more than any held or cancelled delivery
// needs to surface, at a cost of well under a millisecond of test time each.
export const NEGATIVE_FRAMES = 120;

export function installManualFrames() {
    const names = ['requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback'];
    const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const scheduled = new Map();
    let nextId = 1;
    const request = run => { const id = nextId++; scheduled.set(id, run); return id; };
    const cancel = id => { scheduled.delete(id); };
    globalThis.requestAnimationFrame = callback => request(() => callback(performance.now()));
    globalThis.requestIdleCallback = callback => request(() => callback({ didTimeout: false, timeRemaining: () => 16 }));
    globalThis.cancelAnimationFrame = cancel;
    globalThis.cancelIdleCallback = cancel;
    // setImmediate runs after every pending promise continuation.
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const frames = {
        // One rendered frame: the render loop's once-per-frame observer sample
        // (which also opens the adaptive scheduler's next frame budget), then
        // every callback scheduled before the frame began. Returns how many
        // queue flushes ran, so a negative can prove it drove the queues.
        async frame() {
            await settle();
            noteFrameChunkObserver(0, 0);
            const due = [...scheduled.values()];
            scheduled.clear();
            for (const run of due) run();
            await settle();
            return due.length;
        },
        async run(count) {
            let flushes = 0;
            for (let frame = 0; frame < count; frame++) flushes += await frames.frame();
            return flushes;
        },
        async until(predicate, message = 'condition did not become true', maxFrames = 200) {
            for (let frame = 0; frame < maxFrames; frame++) {
                if (predicate()) return;
                await frames.frame();
            }
            assert.fail(message);
        },
        pending: () => scheduled.size,
        restore() {
            for (const [name, descriptor] of saved) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else delete globalThis[name];
            }
            resetFrameChunkObserver();
        },
    };
    return frames;
}
