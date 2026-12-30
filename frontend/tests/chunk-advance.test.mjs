import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { createContext, FakeElement, loadScript } from './test-harness.mjs';

const vmCall = (context, expression) => vm.runInContext(expression, context);

/** Build a media-element playback session with the chunk-advance machinery wired up.
 *
 * `gate` optionally holds playNextSegment open so tests can observe an in-flight transition.
 */
async function setupPlayer({ chunks = 3, duration = 60, currentTime = 59.8, gate = null } = {}) {
    const { context, document } = createContext();
    context.console = { error() {}, log() {}, warn() {} };

    const audio = document.register('audioPlayer', new FakeElement('audio'));
    document.register('playButton', new FakeElement('button'));
    document.register('speedControl', new FakeElement('select')).value = '1';
    context.URL = { createObjectURL: () => 'blob:test', revokeObjectURL() {} };

    audio.currentTime = currentTime;
    audio.duration = duration;
    audio.readyState = 4;
    audio.src = 'blob:test';
    audio.load = () => {};
    audio.play = () => Promise.resolve();

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream-audio.js');

    vmCall(context, `state.book = {
        total_chunks: ${chunks},
        chunks: Array.from({length: ${chunks}}, (_, i) => ({_content_hash: 'h' + i, start_idx: 0, end_idx: 1}))
    };`);

    const calls = { advance: 0, releaseAdvance: null };
    // Stub only what touches TTS/network/DOM rendering so tests observe real transitions.
    vmCall(context, `
        saveProgress = async () => {};
        highlightCurrentChunk = () => {};
        updateProgress = () => {};
        playNextSegment = async () => {
            globalThis.__calls.advance++;
            if (globalThis.__gate) await globalThis.__gate;
        };
        // Lives in stream.js, which these tests intentionally don't load.
        updatePlayButton = () => {};
    `);
    context.__calls = calls;
    context.__gate = gate;

    vmCall(context, 'setupAudioPlayer()');  // registers the pause/ended/timeupdate handlers
    return { context, document, audio, calls };
}

test('a finished clip advances to the next chunk when duration is unreported', async () => {
    const { context, audio } = await setupPlayer({ duration: NaN });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 3; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 3};`);

    // Browsers report Infinity/NaN duration for streamed Opus blobs; the proximity check can
    // never fire there, so only an explicit `ended` event can advance playback.
    audio.currentTime = 42;
    audio.dispatchEvent({ type: 'ended' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(vmCall(context, 'state.currentChunk'), 1);
    assert.equal(context.__calls.advance, 1);
});

test('an end-of-clip pause advances instead of marking playback paused', async () => {
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 59.9 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 4; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 4};`);

    // Browsers set paused=true and fire `pause` before `ended`; the pause handler must not read
    // that as "user stopped" while the next chunk is still being generated.
    audio.dispatchEvent({ type: 'pause' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(vmCall(context, 'state.isPlaying'), true);
    assert.equal(vmCall(context, 'state.currentChunk'), 1);
});

test('a pause mid-clip still stops playback (OS suspension detection intact)', async () => {
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 20 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 5; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 5};`);

    audio.dispatchEvent({ type: 'pause' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(vmCall(context, 'state.isPlaying'), false);
    assert.equal(vmCall(context, 'state.currentChunk'), 0);
});

test('a finished clip on the last chunk stops playback and reports completion', async () => {
    const { context, audio } = await setupPlayer({ chunks: 1 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 6; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 6};`);

    audio.dispatchEvent({ type: 'ended' });
    await new Promise(resolve => setImmediate(resolve));

    // Real stopPlaying runs here (no stub) — playback must end cleanly on the last chunk.
    assert.equal(vmCall(context, 'state.isPlaying'), false);
    assert.equal(vmCall(context, 'state.currentChunk'), 0);
});

test('watchdog advances a finished clip instead of replaying it from zero', async () => {
    let tick = null;
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 59.8 });
    vmCall(context, `state.currentChunk = 1; state.audioPlaybackId = 11; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 1, mode: 'media-element', playbackId: 11};`);

    let playCalls = 0;
    audio.paused = true;
    audio.play = () => { playCalls++; return Promise.resolve(); };
    context.setInterval = fn => { tick = fn; return 99; };   // capture the watchdog body
    vmCall(context, 'startAudioWatchdog()');
    assert.equal(typeof tick, 'function');

    tick();
    await new Promise(resolve => setImmediate(resolve));

    // play() on an ended element seeks back to 0 (replaying the chunk) — it must not be called.
    assert.equal(playCalls, 0);
    assert.equal(vmCall(context, 'state.currentChunk'), 2);
});

test('watchdog still resumes a genuinely suspended mid-clip segment', async () => {
    let tick = null;
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 15 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 12; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 12};`);

    let playCalls = 0;
    audio.paused = true;
    audio.play = () => { playCalls++; return Promise.resolve(); };
    context.setInterval = fn => { tick = fn; return 98; };
    vmCall(context, 'startAudioWatchdog()');

    tick();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(playCalls, 1);
    assert.equal(vmCall(context, 'state.currentChunk'), 0);
});

test('a refused autoplay asks for a gesture instead of retrying silently forever', async () => {
    const { context, document: doc, audio } = await setupPlayer({ duration: 60, currentTime: 5 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 13; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 13};`);

    let playCalls = 0;
    audio.paused = true;
    audio.play = () => {
        playCalls++;
        return Promise.reject(Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' }));
    };

    // showToast writes into #toast — register it up front so the prompt is observable.
    const toastEl = doc.register('toast', new FakeElement());

    // loadeddata fires with playback paused — iOS refuses the programmatic play().
    audio.dispatchEvent({ type: 'loadeddata' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vmCall(context, 'state.needsResumeGesture'), true);
    assert.match(toastEl.textContent, /tap play/i);

    // The watchdog must stop hammering play() until a gesture arrives.
    let tick = null;
    context.setInterval = fn => { tick = fn; return 97; };
    vmCall(context, 'startAudioWatchdog()');
    const callsBeforePromptSuppression = playCalls;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(playCalls, callsBeforePromptSuppression);

    // Repeated refusals keep suppressing retries and never re-prompt or escalate.
    audio.dispatchEvent({ type: 'loadeddata' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(playCalls, callsBeforePromptSuppression);
    assert.match(toastEl.textContent, /tap play/i);

    // A real playback start clears the flag so retries resume normally afterwards.
    audio.dispatchEvent({ type: 'play' });
    assert.equal(vmCall(context, 'state.needsResumeGesture'), false);
});

test('a mid-clip timeupdate does not advance (event object must not count as force)', async () => {
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 1.0 });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 14; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 14};`);

    // Regression: timeupdate was registered as a bare listener, so the Event passed as
    // `force` was truthy and every timeupdate (~1s in) skipped the chunk.
    audio.dispatchEvent({ type: 'timeupdate' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(vmCall(context, 'state.currentChunk'), 0);
    assert.equal(context.__calls.advance, 0);
    assert.equal(vmCall(context, 'state.isTransitioning'), false);

    // Near the end, the same (unforced) path still advances.
    audio.currentTime = 59.8;
    audio.dispatchEvent({ type: 'timeupdate' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(vmCall(context, 'state.currentChunk'), 1);
    assert.equal(context.__calls.advance, 1);
});

test('transition is not doubled when ended follows a proximity trigger', async () => {
    let releaseAdvance;
    const gate = new Promise(resolve => { releaseAdvance = resolve; });
    const { context, audio } = await setupPlayer({ duration: 60, currentTime: 59.7, gate });
    vmCall(context, `state.currentChunk = 0; state.audioPlaybackId = 8; state.isPlaying = true;
        state.currentAudioSegment = {chunkIndex: 0, mode: 'media-element', playbackId: 8};`);

    // timeupdate proximity fires first and the transition stays in flight (next chunk still generating).
    audio.dispatchEvent({ type: 'timeupdate' });
    assert.equal(vmCall(context, 'state.isTransitioning'), true);
    assert.equal(context.__calls.advance, 1);

    // The real `ended` arrives while that transition is running — it must be ignored.
    audio.dispatchEvent({ type: 'ended' });
    await new Promise(resolve => setImmediate(resolve));
    releaseAdvance();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(context.__calls.advance, 1);
    assert.equal(vmCall(context, 'state.currentChunk'), 1);
});