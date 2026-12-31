// The notes along the bottom edge stand clear above a host page's own bar. shell.css lifts them
// with a margin, which an inline margin on the element would silently cancel.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('shell.css lifts the message, the sound button and the night notice by the page\'s inset', () => {
    assert.match(read('ui/shell.css'),
        /:is\(\.station-3d-toast, \.station-3d-sound-prompt, \.station-3d-night-notice\) \{\s*margin: 0 0 var\(--station3d-host-bottom-inset, 0px\);/);
});

for (const [file, variable] of [['ui/sound-prompt.js', 'promptEl'], ['ui/night-notice.js', 'noticeEl']]) {
    test(`${file} leaves the margin to shell.css`, () => {
        const inline = read(file).split(`${variable}.style.cssText = [`)[1].split('].join')[0];
        assert.doesNotMatch(inline, /'margin/);
    });
}
