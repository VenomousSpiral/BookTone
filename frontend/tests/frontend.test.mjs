import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createContext, FakeElement, loadScript } from './test-harness.mjs';

test('escapes HTML and attribute values', async () => {
    const { context } = createContext();
    await loadScript(context, 'frontend/static/js/util.js');

    assert.equal(
        vmCall(context, 'esc(`<script>"&</script>`)'),
        '&lt;script&gt;&quot;&amp;&lt;/script&gt;'
    );
    assert.equal(vmCall(context, String.raw`escAttr("a'b\\c\nd")`), "a\\'b\\\\c\\nd");
});

test('bindActionHandlers dispatches declarative actions', async () => {
    const { context, document } = createContext();
    await loadScript(context, 'frontend/static/js/util.js');

    vmCall(context, `globalThis.calls = [];
        bindActionHandlers({
            click: { save: (event, target) => globalThis.calls.push([event.type, target.dataset.action]) }
        })`);

    const target = new FakeElement('button');
    target.dataset.action = 'save';
    const eventTarget = { type: 'click', target };
    document.dispatchEvent(eventTarget);

    assert.deepEqual(JSON.parse(JSON.stringify(context.calls)), [['click', 'save']]);
});

test('formats time with hours only when needed', async () => {
    const { context, document } = createContext();
    document.register('loadingOverlay');
    await loadScript(context, 'frontend/static/js/stream-state.js');

    assert.equal(vmCall(context, 'formatTime(0)'), '0:00');
    assert.equal(vmCall(context, 'formatTime(65)'), '1:05');
    assert.equal(vmCall(context, 'formatTime(3661)'), '1:01:01');
});

test('Escape closes stream modals and restores focus to the opener', async () => {
    const { context, document } = createContext();
    const opener = document.register('settingsButton', new FakeElement('button'));
    const modal = document.register('settingsModal', new FakeElement('div'));
    const themeSelector = new FakeElement('select');
    const firstControl = new FakeElement('button');
    firstControl.ownerDocument = document;
    themeSelector.ownerDocument = document;
    modal.querySelector = selector => selector.includes('select') ? themeSelector : firstControl;
    modal.classList.add('modal');

    await loadScript(context, 'frontend/static/js/stream-state.js');

    opener.focus();
    vmCall(context, `showModal('settings')`);
    assert.equal(modal.style.display, 'flex');
    assert.equal(modal.getAttribute('aria-hidden'), 'false');
    assert.equal(document.activeElement, firstControl);
    assert.equal(themeSelector.focused, false);

    document.dispatchEvent({ type: 'keydown', key: 'Escape' });

    assert.equal(modal.style.display, 'none');
    assert.equal(modal.getAttribute('aria-hidden'), 'true');
    assert.equal(document.activeElement, opener);
});

test('stream modals permit touch scrolling', async () => {
    const css = await readFile(new URL('../static/css/stream.css', import.meta.url), 'utf8');

    assert.match(css, /\.modal\s*\{[^}]*touch-action:\s*pan-y;/s);
    assert.match(css, /\.modal-content\s*\{[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s);
});

test('failed batch text loads fall back to individual chunk requests', async () => {
    const { context, document } = createContext();
    context.console = { error() {}, log() {}, warn() {} };
    const chunk = new FakeElement();
    chunk.dataset.chunkIndex = '0';
    chunk.dataset.loaded = 'false';
    document.querySelector = () => chunk;
    context.EBOOK_PATH = '/books/example.epub';
    let requestCount = 0;
    context.fetch = async url => {
        requestCount++;
        if (String(url).includes('text-batch')) return { ok: false };
        return { ok: true, json: async () => ({ text: 'Recovered chunk text' }) };
    };

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream-text.js');
    vmCall(context, 'isBookmarked = () => false');
    await vmCall(context, 'loadChunksBatch([0])');

    assert.equal(requestCount, 2);
    assert.equal(chunk.dataset.loaded, 'true');
    assert.equal(chunk.children[0].textContent, 'Recovered chunk text');
    assert.equal(vmCall(context, 'state.loadingChunks.has(0)'), false);
});

test('progress dragging previews the target chunk within the current chapter', async () => {
    const { context, document } = createContext();
    document.register('speedControl', new FakeElement('select')).value = '1';
    document.register('currentPosition');
    document.register('totalProgress');
    document.register('timeEstimate');

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream.js');
    await loadScript(context, 'frontend/static/js/stream-text.js');

    vmCall(context, `state.book = {
        total_chunks: 4,
        total_chars: 40,
        chunks: [{start_idx: 0}, {start_idx: 10}, {start_idx: 20}, {start_idx: 30}],
        chapters: [{start_chunk: 1, end_chunk: 2, start_idx: 10, end_idx: 30, length: 20}]
    };
    state.currentChunk = 1;
    state.progressMode = 'chapter';
    globalThis.jumpedTo = null;
    jumpToChunk = index => { jumpedTo = index; };
    updateProgressVisual(100);
    seekToPosition(100);`);

    assert.equal(document.getElementById('totalProgress').textContent, '100% (Ch)');
    assert.equal(document.getElementById('currentPosition').textContent, 'Chunk 2 / 2 in chapter');
    assert.equal(context.jumpedTo, 2);
});

test('closing Settings leaves download completion polling active', async () => {
    const { context, document } = createContext();
    const settingsModal = document.register('settingsModal', new FakeElement());
    const clearedIntervals = [];
    context.clearInterval = id => clearedIntervals.push(id);

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream-cache.js');
    await loadScript(context, 'frontend/static/js/stream.js');

    vmCall(context, 'streamPollInterval = 42; closeSettingsModal()');

    assert.equal(settingsModal.style.display, 'none');
    assert.equal(clearedIntervals.includes(42), false);
});

test('stream model loading refreshes voices from the per-model endpoint', async () => {
    const { context } = createContext();
    const requests = [];
    context.fetch = async url => {
        requests.push(String(url));
        if (url === '/api/openai/models') {
            return {
                ok: true,
                json: async () => ({
                    OmniVoice: {
                        base_url: 'http://omnivoice.test/v1',
                        voices: ['configured-voice']
                    }
                })
            };
        }
        return { ok: true, json: async () => ['Narrator-UK', 'Jessica'] };
    };

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream.js');
    await vmCall(context, 'loadModels()');

    assert.deepEqual(
        Array.from(vmCall(context, 'state.models.OmniVoice.voices')),
        ['Narrator-UK', 'Jessica']
    );
    assert.equal(vmCall(context, 'state.settings.preferred_voice'), 'Narrator-UK');
    assert.deepEqual(requests, ['/api/openai/models', '/api/openai/models/OmniVoice/voices']);
});

test('generate modal uses live voices for the initially selected model', async () => {
    const { context, document } = createContext();
    const modal = document.register('generateCacheModal');
    context.API_BASE = '/api';
    const requests = [];
    context.fetch = async url => {
        requests.push(String(url));
        if (url === '/api/stream/settings') {
            return { ok: true, json: async () => ({ preferred_model: 'OmniVoice', preferred_voice: 'configured-voice' }) };
        }
        if (url === '/api/openai/models') {
            return {
                ok: true,
                json: async () => ({ OmniVoice: { name: 'OmniVoice', base_url: 'http://omnivoice.test/v1', voices: ['configured-voice'] } })
            };
        }
        if (url === '/api/openai/models/OmniVoice/voices') {
            return { ok: true, json: async () => ['Narrator-UK', 'Jessica'] };
        }
        throw new Error(`Unexpected request: ${url}`);
    };

    await loadScript(context, 'frontend/static/js/util.js');
    await loadScript(context, 'frontend/static/js/file-manager.js');
    vmCall(context, `
        createOption = (value, text) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            return option;
        };
        showToast = () => {};
    `);
    await vmCall(context, "showGenerateCacheModal('/books/example.epub')");

    assert.ok(requests.includes('/api/openai/models/OmniVoice/voices'), 'initial model voices fetched live');
    assert.match(modal.innerHTML, /Narrator-UK/);
    assert.match(modal.innerHTML, /Jessica/);
    assert.doesNotMatch(modal.innerHTML, /configured-voice/);
});

test('generate modal falls back to configured voices when live discovery fails', async () => {
    const { context, document } = createContext();
    const modal = document.register('generateCacheModal');
    context.API_BASE = '/api';
    context.fetch = async url => {
        if (url === '/api/stream/settings') {
            return { ok: true, json: async () => ({ preferred_model: 'OmniVoice', preferred_voice: 'configured-voice' }) };
        }
        if (url === '/api/openai/models') {
            return {
                ok: true,
                json: async () => ({ OmniVoice: { name: 'OmniVoice', base_url: 'http://omnivoice.test/v1', voices: ['configured-voice'] } })
            };
        }
        return { ok: false, json: async () => [] };
    };

    await loadScript(context, 'frontend/static/js/util.js');
    await loadScript(context, 'frontend/static/js/file-manager.js');
    vmCall(context, 'showToast = () => {};');
    await vmCall(context, "showGenerateCacheModal('/books/example.epub')");

    assert.match(modal.innerHTML, /<option value="configured-voice" selected>configured-voice<\/option>/);
});

test('changing the generate model loads live voices with an encoded model name', async () => {
    const { context, document } = createContext();
    const modelSelect = document.register('genCacheModel', new FakeElement('select'));
    const voiceSelect = document.register('genCacheVoice', new FakeElement('select'));
    modelSelect.value = 'Omni Voice & Co';
    context.API_BASE = '/api';
    const requests = [];
    context.fetch = async url => {
        requests.push(String(url));
        return { ok: true, json: async () => ['Live Voice'] };
    };

    await loadScript(context, 'frontend/static/js/util.js');
    await loadScript(context, 'frontend/static/js/file-manager.js');
    vmCall(context, `
        createOption = (value, text) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            return option;
        };
    `);
    await vmCall(context, 'updateGenCacheVoices()');

    assert.deepEqual(requests, ['/api/openai/models/Omni%20Voice%20%26%20Co/voices']);
    assert.deepEqual(voiceSelect.children.map(option => option.value), ['Live Voice']);
});

test('mobile media playback retries a failed segment from a fresh URL', async () => {
    const { context, document } = createContext();
    const audio = document.register('audioPlayer', new FakeElement('audio'));
    document.register('playButton', new FakeElement('button'));
    document.register('speedControl', new FakeElement('select')).value = '1';
    audio.currentTime = 0;
    audio.readyState = 1;
    audio.load = () => audio.dispatchEvent({ type: 'pause' });
    let playCount = 0;
    audio.play = () => {
        playCount++;
        return playCount === 1
            ? Promise.reject(new Error('Temporary media startup failure'))
            : Promise.resolve();
    };
    const createdUrls = [];
    context.URL = {
        createObjectURL: () => `blob:test-${createdUrls.push(createdUrls.length + 1)}`,
        revokeObjectURL() {}
    };

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream-audio.js');
    await loadScript(context, 'frontend/static/js/stream.js');
    await vmCall(context, `state.book = {
        total_chunks: 1,
        chunks: [{_content_hash: 'chunk-hash', start_idx: 0, end_idx: 20}]
    };
    state.currentChunk = 0;
    state.audioPlaybackId = 7;
    state.isPlaying = true;
    state.audioCache.set('chunk-hash', {});
    playMediaChunk(0, 'chunk-hash', state.audioCache.get('chunk-hash'), 7);`);

    assert.equal(playCount, 2);
    assert.equal(audio.src, 'blob:test-2');
    assert.equal(vmCall(context, 'state.currentAudioSegment.retryCount'), 1);
    assert.equal(vmCall(context, 'state.isPlaying'), true);
});

test('media element errors retry the current chunk without legacy book fields', async () => {
    const { context, document } = createContext();
    context.console = { error() {}, log() {}, warn() {} };
    const audio = document.register('audioPlayer', new FakeElement('audio'));
    document.register('playButton', new FakeElement('button'));
    document.register('speedControl', new FakeElement('select')).value = '1';
    audio.currentTime = 3;
    audio.load = () => {};
    let playCount = 0;
    audio.play = () => {
        playCount++;
        return Promise.resolve();
    };
    context.URL = {
        createObjectURL: () => 'blob:recovered',
        revokeObjectURL() {}
    };

    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream-audio.js');
    await loadScript(context, 'frontend/static/js/stream.js');
    vmCall(context, `state.book = {
        total_chunks: 1,
        chunks: [{_content_hash: 'chunk-hash', start_idx: 0, end_idx: 20}]
    };
    state.currentChunk = 0;
    state.audioPlaybackId = 9;
    state.isPlaying = true;
    state.audioCache.set('chunk-hash', {});
    state.currentAudioSegment = {
        chunkIndex: 0, mode: 'media-element', playbackId: 9, retryCount: 0
    };
    setupAudioPlayer();`);

    await audio.listeners.get('error')[0]({ type: 'error', message: 'Temporary decoder error' });

    assert.equal(playCount, 1);
    assert.equal(vmCall(context, 'state.currentAudioSegment.retryCount'), 1);
    assert.equal(vmCall(context, 'state.isPlaying'), true);
});

test('chunk controls expose keyboard activation and bookmark state', async () => {
    const { context, document } = createContext();
    document.register('loadingOverlay');
    await loadScript(context, 'frontend/static/js/stream-state.js');
    await loadScript(context, 'frontend/static/js/stream.js');
    await loadScript(context, 'frontend/static/js/stream-text.js');

    vmCall(context, `state.progress = { bookmark_indices: [3] };
        globalThis.jumpedTo = [];
        globalThis.loadAndJumpToChunk = index => jumpedTo.push(index)`);

    const chunk = vmCall(context, 'createChunkElement(3)');
    assert.equal(chunk.getAttribute('role'), 'button');
    assert.equal(chunk.getAttribute('tabindex'), '0');
    assert.equal(chunk.getAttribute('aria-label'), 'Jump to text chunk 4');
    assert.equal(chunk.classList.contains('bookmarked'), true);

    chunk.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        preventDefault() {}
    });
    chunk.dispatchEvent({
        type: 'keydown',
        key: ' ',
        preventDefault() {}
    });

    assert.deepEqual(Array.from(context.jumpedTo), [3, 3]);
});

test('renders breadcrumbs with safe text nodes and navigation callbacks', async () => {
    const { context, document } = createContext();
    document.register('filesTab', new FakeElement('button'));
    document.register('modelsTab', new FakeElement('button'));
    await loadScript(context, 'frontend/static/js/util.js');
    await loadScript(context, 'frontend/static/js/app.js');

    const container = document.createElement('nav');
    const paths = [];
    context.paths = paths;
    context.container = container;
    vmCall(context, `renderBreadcrumb(container, 'books/fiction', path => paths.push(path), 'Home')`);

    assert.equal(container.children[0].textContent, 'Home');
    assert.equal(container.children[2].textContent, 'books');
    assert.equal(container.children[4].textContent, 'fiction');
    const links = container.children.filter(child => child.tagName === 'SPAN');
    assert.equal(links.at(-1).textContent, 'fiction');
    links.at(-1).onclick();
    assert.deepEqual(Array.from(paths), ['books/fiction']);
});

test('sorts directories first and applies requested file ordering', async () => {
    const { context, document } = createContext();
    for (const id of ['filesTab', 'modelsTab']) document.register(id, new FakeElement('button'));
    await loadScript(context, 'frontend/static/js/util.js');
    await loadScript(context, 'frontend/static/js/app.js');
    await loadScript(context, 'frontend/static/js/file-manager.js');

    const files = [
        { name: 'z.txt', path: 'z.txt', is_directory: false, modified: 30 },
        { name: 'a-folder', path: 'a-folder', is_directory: true, modified: 1 },
        { name: 'a.txt', path: 'a.txt', is_directory: false, modified: 20 }
    ];
    context.files = files;
    const sorted = vmCall(context, 'applySortToFiles(files, "name")');

    assert.deepEqual(Array.from(sorted, file => file.name), ['a-folder', 'a.txt', 'z.txt']);
    assert.deepEqual(Array.from(files, file => file.name), ['z.txt', 'a-folder', 'a.txt']);
});

test('download progress shows elapsed time and a cautious time-left estimate', async () => {
    const { context, document } = createContext();
    for (const id of ['filesTab', 'modelsTab']) document.register(id, new FakeElement('button'));
    await loadScript(context, 'frontend/static/js/file-manager.js');

    const now = Date.parse('2026-01-01T00:15:00Z');
    const startedAt = '2026-01-01T00:00:00Z';
    context.now = now;
    context.startedAt = startedAt;

    assert.equal(
        vmCall(context, `getDownloadTimingLabel({
            created_at: startedAt, status: 'converting', progress_pct: 50, format_type: 'm4b'
        }, now)`),
        'Elapsed 15m 0s · ~15 min remaining'
    );
    assert.equal(
        vmCall(context, `getDownloadTimingLabel({
            created_at: startedAt, status: 'converting', progress_pct: 85, format_type: 'm4b'
        }, now)`),
        'Elapsed 15m 0s · Finalizing'
    );
    assert.equal(
        vmCall(context, `getDownloadTimingLabel({
            created_at: startedAt, status: 'converting', progress_pct: 10, format_type: 'm4b'
        }, now)`),
        'Elapsed 15m 0s'
    );
});

test('frontend templates keep behavior out of inline event attributes', async () => {
    const [index, stream] = await Promise.all([
        readFile(new URL('../templates/index.html', import.meta.url), 'utf8'),
        readFile(new URL('../templates/stream.html', import.meta.url), 'utf8')
    ]);

    assert.doesNotMatch(`${index}\n${stream}`, /\bon(?:click|change|input|submit|mousedown|mouseup|touchstart|touchend)=/i);
    assert.match(stream, /\/static\/css\/stream\.css/);
    assert.match(stream, /data-action="progress"/);
});

function vmCall(context, expression) {
    return vm.runInContext(expression, context);
}
