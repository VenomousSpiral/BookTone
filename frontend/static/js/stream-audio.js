// Audio playback, controls, caching, and prefetching
// Depends on: stream-state.js (state, DOM, API_BASE, log, etc.)

let audioContext = null;
let mediaRecoveryPromise = null;

function isIOSMediaMode() {
    const userAgent = navigator.userAgent || '';
    const platform = navigator.platform || '';
    return /iPad|iPhone|iPod/.test(userAgent) ||
        (platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function getAudioContext() {
    if (!audioContext || audioContext.state === 'closed') {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return null;
        audioContext = new AudioContextClass();
    }
    return audioContext;
}

async function resumeAudioContext() {
    const context = getAudioContext();
    if (!context) return null;
    if (context.state === 'suspended') await context.resume();
    return context.state === 'running' ? context : null;
}

function canUseWebAudio() {
    return !isIOSMediaMode() && !document.hidden &&
        !!(window.AudioContext || window.webkitAudioContext);
}

function getAudioCacheKey(chunkIndex) {
    const chunk = state.book?.chunks?.[chunkIndex];
    return chunk?._content_hash || `idx-${chunkIndex}`;
}

function revokeMediaPrefetch(cacheKey) {
    const entry = state.mediaPrefetchCache.get(cacheKey);
    if (!entry) return;
    try { entry.element.removeAttribute('src'); entry.element.load(); } catch (e) {}
    try { URL.revokeObjectURL(entry.url); } catch (e) {}
    state.mediaPrefetchCache.delete(cacheKey);
}

function isPooledMediaUrl(url) {
    for (const entry of state.mediaPrefetchCache.values()) {
        if (entry.url === url) return true;
    }
    return false;
}

function warmMediaElement(cacheKey, audioBlob) {
    if (state.mediaPrefetchCache.has(cacheKey)) return;
    const element = document.createElement('audio');
    element.preload = 'auto';
    element.playsInline = true;
    const url = URL.createObjectURL(audioBlob);
    element.src = url;
    element.load();
    state.mediaPrefetchCache.set(cacheKey, { element, url });
    element.addEventListener('error', () => {
        if (state.mediaPrefetchCache.get(cacheKey)?.element === element) {
            revokeMediaPrefetch(cacheKey);
        }
    }, { once: true });
    log('media-prefetch-start', cacheKey);
}

async function decodeAudioBlob(cacheKey, audioBlob) {
    if (state.audioBufferCache.has(cacheKey)) return state.audioBufferCache.get(cacheKey);
    if (!canUseWebAudio()) return null;

    const existing = state.audioDecodeInFlight.get(cacheKey);
    if (existing) return existing;

    const decodePromise = (async () => {
        const context = await resumeAudioContext();
        if (!context) return null;
        log('audio-decode-start', cacheKey);
        const decoded = await context.decodeAudioData(await audioBlob.arrayBuffer());
        state.audioBufferCache.set(cacheKey, decoded);
        log('audio-decode-finished', cacheKey);
        return decoded;
    })();

    state.audioDecodeInFlight.set(cacheKey, decodePromise);
    try {
        return await decodePromise;
    } catch (error) {
        logError(`Audio decode failed for ${cacheKey}`, error);
        return null;
    } finally {
        state.audioDecodeInFlight.delete(cacheKey);
    }
}

async function prepareAudio(cacheKey, audioBlob) {
    if (isIOSMediaMode() || document.hidden) {
        warmMediaElement(cacheKey, audioBlob);
        return null;
    }
    return decodeAudioBlob(cacheKey, audioBlob);
}

function stopWebAudioSource() {
    const segment = state.currentAudioSegment;
    if (!segment?.source) return;
    try { segment.source.onended = null; segment.source.stop(); } catch (e) {}
    try { segment.source.disconnect(); } catch (e) {}
    segment.source = null;
}

function getWebAudioOffset(segment) {
    const context = getAudioContext();
    if (!context || segment?.startedAt == null) return segment?.offset || 0;
    const speed = segment.playbackRate || 1;
    return Math.min(segment.duration, (context.currentTime - segment.startedAt) * speed + (segment.offset || 0));
}

/** Attempt to resume a media-element segment the OS suspended while backgrounded. */
async function resumeMediaPlayback(segment) {
    if (!segment || segment.mode !== 'media-element') return false;

    // Web Audio context may be suspended by iOS after long backgrounds.
    await (async () => { try { await resumeAudioContext(); } catch (e) {} })();

    const audio = DOM.audio;
    if (!audio || !state.isPlaying || state.isTransitioning) return false;

    // Re-warm prefetch elements the OS may have evicted while hidden.
    for (const key of Array.from(state.mediaPrefetchCache.keys())) {
        try { state.mediaPrefetchCache.get(key).element.load(); } catch (e) {}
    }

    if (audio.paused && !audio.error) {
        try {
            await audio.play();
            return true;
        } catch (e) {
            // Fall through — the watchdog below will retry or recover.
        }
    }
    return false;
}

/** Retry a media segment that is still paused after returning to foreground. */
async function retryStalledMediaPlayback(segment) {
    if (!segment || segment.mode !== 'media-element' || !state.isPlaying) return;

    const audio = DOM.audio;
    if (!audio || state.isTransitioning || state.currentAudioSegment !== segment) return;

    if (audio.error) {
        await recoverMediaPlayback(segment, audio.error);
        return;
    }
    if (!audio.paused) return;  // Already resumed.

    try { await audio.play(); } catch (e) {}
}

/**
 * iOS/Safari refuse programmatic play() after backgrounding or a long silent stretch.
 * Retrying on the watchdog timer can never succeed without a user gesture, so surface one
 * prompt and stop hammering play(); any real 'play' event clears the flag.
 */
function handleAutoplayBlock(errorMsg = '') {
    if (state.needsResumeGesture) return;  // Already prompted for this stall.
    state.needsResumeGesture = true;
    logError('Playback refused until a user gesture', errorMsg);
    showToast('Tap play to resume audio');
}

function reportMediaPlaybackFailure(error, playbackId) {
    logError('Audio playback recovery failed', error);
    if (state.audioPlaybackId !== playbackId || !state.isPlaying) return;
    state.isPlaying = false;
    state.isGeneratingAudio = false;
    updatePlayButton();
    showToast('This audio segment could not be played. Tap play to retry.');
}

function recoverMediaPlayback(segment, error) {
    if (!segment || segment.mode !== 'media-element' || !state.isPlaying ||
        state.isGeneratingAudio || state.isUserStopping ||
        segment.playbackId !== state.audioPlaybackId ||
        segment.chunkIndex !== state.currentChunk) {
        return Promise.resolve(false);
    }
    if (mediaRecoveryPromise?.playbackId === segment.playbackId) {
        return mediaRecoveryPromise.promise;
    }

    const playbackId = segment.playbackId;
    const retryCount = segment.retryCount || 0;
    const cacheKey = getAudioCacheKey(segment.chunkIndex);
    const audioBlob = state.audioCache.get(cacheKey);
    if (!audioBlob || retryCount >= 1) {
        reportMediaPlaybackFailure(error || new Error('Audio source failed'), playbackId);
        return Promise.resolve(false);
    }

    const currentTime = DOM.audio?.currentTime;
    const offset = Number.isFinite(currentTime) && currentTime > 0
        ? currentTime
        : segment.offset || 0;

    state.isTransitioning = true;
    let recoveryPromise;
    recoveryPromise = (async () => {
        try {
            const started = await playMediaChunk(
                segment.chunkIndex,
                cacheKey,
                audioBlob,
                playbackId,
                offset,
                retryCount + 1
            );
            return started && state.isPlaying &&
                state.audioPlaybackId === playbackId &&
                state.currentAudioSegment?.retryCount > retryCount;
        } catch (retryError) {
            reportMediaPlaybackFailure(retryError, playbackId);
            return false;
        } finally {
            if (state.audioPlaybackId === playbackId) state.isTransitioning = false;
            if (mediaRecoveryPromise?.promise === recoveryPromise) mediaRecoveryPromise = null;
        }
    })();
    mediaRecoveryPromise = { playbackId, promise: recoveryPromise };

    return recoveryPromise;
}

// ========== AUDIO PLAYER SETUP ==========
function setupAudioPlayer() {
    const audio = DOM.audio;

    // Wrap, don't pass handleChunkTransition directly: event listeners receive the Event
    // as the first argument, which would be truthy and bypass the proximity check in
    // handleChunkTransition(force) — advancing on the first timeupdate (~1s in).
    audio.addEventListener('timeupdate', () => {
        handleChunkTransition(false).catch(error => logError('Chunk transition failed', error));
    });

    audio.addEventListener('error', (event) => {
        if (state.isUserStopping || state.isGeneratingAudio || !state.isPlaying) return;
        const segment = state.currentAudioSegment;
        if (segment?.mode !== 'media-element') return;

        logError('Audio element error', audio.error || event);
        return recoverMediaPlayback(segment, audio.error || event);
    });

    audio.addEventListener('pause', () => {
        // Browser fired pause during playback — stop unless we're actively generating.
        if (state.currentAudioSegment?.mode === 'web-audio') return;
        if (!state.isPlaying || state.isGeneratingAudio || state.isTransitioning) return;

        // A pause raised at the end of a clip is not a user or OS suspension: browsers set
        // paused=true and fire `pause` *before* `ended`. Treating it as "stopped" stranded
        // playback on a finished chunk — most visible with large chunks, where the next
        // segment needs seconds to generate. Advance instead.
        if (isMediaAtEnd(audio)) {
            handleChunkTransition(true).catch(error => logError('End-of-clip transition failed', error));
            return;
        }

        state.isPlaying = false;
        updatePlayButton();
    });

    // Detect chunk end explicitly. The old logic inferred it from timeupdate proximity,
    // which silently fails when a browser reports Infinity/NaN duration for streamed Opus
    // blobs, or skips the final window while the tab is throttled — playback then parked on
    // a finished segment showing "paused" instead of moving to the next chunk.
    audio.addEventListener('ended', () => {
        if (state.currentAudioSegment?.mode === 'web-audio') return;
        handleChunkTransition(true).catch(error => logError('Chunk-ended transition failed', error));
    });

    audio.addEventListener('play', () => {
        // Playback actually started — a previously refused gesture is satisfied.
        state.needsResumeGesture = false;
        if (!state.isPlaying) {
            state.isPlaying = true;
            updatePlayButton();
        }
    });

    audio.addEventListener('loadeddata', async () => {
        if (audio.error) return;  // Element has error — don't try to play.
        if (state.currentAudioSegment?.mode === 'web-audio') return;

        // Once autoplay has been refused, wait for the listener's tap rather than retrying.
        if (state.isPlaying && !state.needsResumeGesture && audio.paused) {
            try {
                await audio.play();
            } catch (err) {
                const errorMsg = err.message || err.toString() || JSON.stringify(err);
                if (errorMsg.includes('abort') || errorMsg.includes('NotAllowed')) {
                    // Autoplay was refused — retrying on a timer never succeeds without a
                    // gesture, so ask the listener for one instead of stalling silently.
                    handleAutoplayBlock(errorMsg);
                } else {
                    state.isPlaying = false;
                    updatePlayButton();
                }
            }
        }
    });

    let resumeWatchdogId = null;

    const stopResumeWatchdog = () => {
        if (resumeWatchdogId) { clearTimeout(resumeWatchdogId); resumeWatchdogId = null; }
    };

    document.addEventListener('visibilitychange', async () => {
        // Foreground: reconcile playback state the OS may have suspended while hidden.
        if (!document.hidden && state.isPlaying && !state.isGeneratingAudio) {
            const segment = state.currentAudioSegment;
            await resumeMediaPlayback(segment);

            // If the element stayed paused after a moment, retry via recovery —
            // iOS fires no error for suspended elements, so watchdog/pause alone can't recover.
            stopResumeWatchdog();
            resumeWatchdogId = setTimeout(async () => {
                resumeWatchdogId = null;
                const currentSegment = state.currentAudioSegment;
                if (!state.isPlaying || !currentSegment) return;
                await retryStalledMediaPlayback(currentSegment);
            }, 1500);
        }

        const segment = state.currentAudioSegment;
        if (document.hidden || segment?.mode !== 'web-audio' || !state.isPlaying) return;

        const offset = getWebAudioOffset(segment);
        const cacheKey = getAudioCacheKey(segment.chunkIndex);
        const audioBlob = state.audioCache.get(cacheKey);
        stopWebAudioSource();
        if (!audioBlob) return;

        state.audioOutputMode = 'media-element';
        try {
            await playMediaChunk(segment.chunkIndex, cacheKey, audioBlob, segment.playbackId, offset);
            log('audio-output-mode-changed', 'media-element');
        } catch (error) {
            logError('Failed to switch Web Audio playback to media element', error);
        }
    });
}

function startAudioWatchdog() {
    if (state.audioWatchdogInterval) clearInterval(state.audioWatchdogInterval);
    state.audioWatchdogInterval = setInterval(() => {
        const audio = DOM.audio;

        // Guard: don't run watchdog if element is in error state.
        if (!audio || !state.isPlaying || audio.error || state.isGeneratingAudio ||
            state.currentAudioSegment?.mode === 'web-audio') return;

        const audioMatchesCurrentChunk = state.currentAudioSegment?.chunkIndex === state.currentChunk;
        if (!audio?.src || !audioMatchesCurrentChunk) return;

        // A finished clip must advance, not be restarted: play() on an ended element seeks
        // back to 0 per spec, which replays the chunk you just heard (or leaves silence).
        if (isMediaAtEnd(audio)) {
            handleChunkTransition(true).catch(error => logError('Watchdog transition failed', error));
            return;
        }

        // Autoplay needs a gesture; timer retries are pointless until one arrives.
        if (state.needsResumeGesture) return;

        if (audio.paused && audio.readyState >= 2) {
            audio.play().catch(err => {
                const errorMsg = err?.message || String(err);
                if (errorMsg.includes('NotAllowed') || errorMsg.includes('abort')) {
                    handleAutoplayBlock(errorMsg);
                }
                // Otherwise keep retrying silently on the next interval.
            });
        }
    }, 500);
}

/** True when the media element has reached (or passed) the end of its current clip. */
function isMediaAtEnd(audio) {
    if (!audio) return false;
    const duration = audio.duration;
    // Duration can be NaN/Infinity for streamed Opus blobs — fall back to `ended`.
    if (Number.isFinite(duration) && duration > 0) {
        return audio.currentTime >= duration - 0.25;
    }
    return !!audio.ended;
}

async function handleChunkTransition(force = false) {
    const audio = DOM.audio;
    if (!state.isPlaying || !audio?.src || state.isTransitioning) return;
    if (state.currentAudioSegment?.mode === 'web-audio') return;

    // Guard: don't transition if element is in error state.
    if (audio.error) {
        _log('[STREAM] Ignoring chunk transition — audio has error');
        return;
    }

    const currentTime = audio.currentTime;
    const duration = audio.duration;

    // Proximity heuristic for the normal path: near the end, or unknown/zero-length clip.
    // `force` skips it entirely — callers that saw a real `ended`/end-of-clip pause know
    // the segment is finished even when duration was reported as NaN/Infinity.
    // Only an explicit `true` forces a transition; any other value (including a stray
    // truthy Event if this is ever registered as a bare listener again) keeps the
    // proximity check.
    if (force !== true && !(duration && currentTime >= duration - 0.5) && !(duration === 0)) return;

    state.isTransitioning = true;
    const thisPlaybackId = state.audioPlaybackId; // Capture CAS token.

    try {
        if (!state.isPlaying || audio.error) return;
        if (state.currentAudioSegment?.playbackId !== state.audioPlaybackId) return;

        if (state.currentAudioSegment?.chunkIndex !== state.currentChunk) {
            _log('[STREAM] Ignoring transition - audio chunk mismatch');
            return;
        }

        if (state.currentChunk >= state.book.total_chunks - 1) {
            stopPlaying();
            showToast('Finished reading the book! 📚');
            return;
        }

        // Verify we haven't been superseded by an error handler or jump.
        if (state.audioPlaybackId !== thisPlaybackId || state.currentAudioSegment?.playbackId !== thisPlaybackId) {
            _log('[STREAM] Playback ID changed during transition, aborting');
            return;
        }

        state.currentChunk++;
        saveProgress();
        await playNextSegment();
    } finally {
        state.isTransitioning = false;
    }
}

// ========== PLAYBACK CONTROLS ==========
async function startPlaying() {
    // Guard against double-start.
    if (state.isGeneratingAudio || state.isPlaying) return;

    state.isPlaying = true;
    state.needsResumeGesture = false;  // Fresh gesture — autoplay retries are allowed again.
    state.hasShownErrorAlert = false;  // Reset alert flag on fresh play attempt.
    updatePlayButton();

    try {
        await resumeAudioContext();
        await loadChunksAround(state.currentChunk, LOAD.RADIUS);
        if (state.isPlaying && !state.isGeneratingAudio) {  // Verify still valid after loading.
            await playNextSegment(true);
        }
    } catch (error) {
        state.isPlaying = false;
        updatePlayButton();
        logError('startPlaying error', error);
        showToast(`Failed to start playback: ${error.message}`);
    }
}

async function pausePlaying() {
    if (!state.isPlaying && !state.isGeneratingAudio) return;  // Guard double-pause.

    state.isPlaying = false;
    state.isGeneratingAudio = false;
    updatePlayButton();
    if (state.currentAudioSegment?.mode === 'web-audio') {
        state.currentAudioSegment.offset = getWebAudioOffset(state.currentAudioSegment);
        stopWebAudioSource();
    } else {
        if (state.currentAudioSegment) {
            state.currentAudioSegment.offset = DOM.audio.currentTime || 0;
        }
        try { DOM.audio.pause(); } catch(e) {}
    }
    await saveProgress();
}

async function stopPlaying() {
    // Guard: prevent double-stop from cascading.
    const wasPlaying = state.isPlaying;
    if (!wasPlaying && !state.isGeneratingAudio) return;

    state.isUserStopping = true;  // Signal to error handler that this is intentional.
    state.isPlaying = false;
    state.isGeneratingAudio = false;
    state.audioPlaybackId++;      // Invalidate all in-flight operations.
    state.isTransitioning = false;
    await saveProgress();
    updatePlayButton();

    const audio = DOM.audio;
    stopWebAudioSource();
    try { audio.pause(); } catch(e) {}
    if (audio && !state.currentAudioBlobUrl) {
        audio.src = '';  // Only clear src if we don't own the blob URL.
    }

    if (state.currentAudioBlobUrl && !isPooledMediaUrl(state.currentAudioBlobUrl)) {
        try { URL.revokeObjectURL(state.currentAudioBlobUrl); } catch(e) {}
        state.currentAudioBlobUrl = null;
    }

    if (state.currentAudioSegment?.url && state.currentAudioSegment.url !== state.currentAudioBlobUrl &&
        !isPooledMediaUrl(state.currentAudioSegment.url)) {
        try { URL.revokeObjectURL(state.currentAudioSegment.url); } catch(e) {}
    }

    state.currentAudioSegment = null;
    state.audioOutputMode = 'media-element';
    state.hasShownErrorAlert = false;  // Reset so user can retry cleanly.
}

async function playWebAudioChunk(chunkIndex, cacheKey, decoded, playbackId, offset = 0) {
    let context;
    try {
        context = await resumeAudioContext();
    } catch (error) {
        logError('Unable to resume Web Audio context; using media fallback', error);
        return false;
    }
    if (!context || !state.isPlaying || state.audioPlaybackId !== playbackId) return false;

    const audio = DOM.audio;
    try { audio.pause(); } catch (e) {}
    stopWebAudioSource();

    const source = context.createBufferSource();
    source.buffer = decoded;
    source.playbackRate.value = parseFloat(DOM.speedControl.value);
    const duration = decoded.duration;
    const startOffset = Math.min(Math.max(0, offset), Math.max(0, duration - 0.001));
    const segment = {
        chunkIndex,
        mode: 'web-audio',
        source,
        buffer: decoded,
        playbackId,
        startedAt: context.currentTime,
        offset: startOffset,
        duration,
        playbackRate: source.playbackRate.value
    };
    source.connect(context.destination);
    source.onended = () => {
        if (state.currentAudioSegment !== segment || !state.isPlaying ||
            state.audioPlaybackId !== playbackId) return;
        if (state.currentChunk >= state.book.total_chunks - 1) {
            stopPlaying();
            showToast('Finished reading the book! 📚');
            return;
        }
        state.currentChunk++;
        saveProgress();
        playNextSegment().catch(error => logError('Web Audio transition failed', error));
    };
    state.currentAudioSegment = segment;
    state.audioOutputMode = 'web-audio';
    source.start(0, segment.offset);
    log('web-audio-source-started', cacheKey);
    return true;
}

async function playMediaChunk(chunkIndex, cacheKey, audioBlob, playbackId, offset = 0, retryCount = 0) {
    const audio = DOM.audio;
    if (!state.isPlaying || state.audioPlaybackId !== playbackId) return false;

    stopWebAudioSource();
    if (state.currentAudioBlobUrl && !isPooledMediaUrl(state.currentAudioBlobUrl)) {
        URL.revokeObjectURL(state.currentAudioBlobUrl);
    }

    const pooled = retryCount === 0 ? state.mediaPrefetchCache.get(cacheKey) : null;
    const audioUrl = pooled?.url || URL.createObjectURL(audioBlob);
    state.currentAudioBlobUrl = audioUrl;
    state.currentAudioSegment = {
        chunkIndex,
        mode: 'media-element',
        url: audioUrl,
        playbackId,
        retryCount
    };
    state.audioOutputMode = 'media-element';

    audio.src = audioUrl;
    if (retryCount > 0) audio.load();
    audio.playbackRate = parseFloat(DOM.speedControl.value);
    if (offset > 0) {
        const setOffset = () => {
            try { audio.currentTime = offset; } catch (e) {}
        };
        if (audio.readyState >= 1) setOffset();
        else audio.addEventListener('loadedmetadata', setOffset, { once: true });
    }

    try {
        await audio.play();
    } catch (err) {
        const errName = err?.name || '';
        const errMsg = err?.message || String(err);
        if (!(errMsg.includes('AbortError') || errMsg.includes('NotAllowed') ||
              errMsg.includes('abort') || errName === 'AbortError')) {
            const segment = state.currentAudioSegment;
            if (retryCount === 0 && segment?.chunkIndex === chunkIndex &&
                segment.playbackId === playbackId) {
                if (await recoverMediaPlayback(segment, err)) return true;
            }
            const playbackError = new Error(`Audio playback failed: ${errMsg}`);
            playbackError.name = 'AudioPlaybackError';
            throw playbackError;
        }
    }
    return true;
}

async function playNextSegment(shouldPlay = false) {
    if (shouldPlay) {
        state.isPlaying = true;
        updatePlayButton();
    }

    if (!state.isPlaying || state.isGeneratingAudio) return;

    // Double-check: don't start generating if we've moved past this chunk.
    const thisPlaybackId = state.audioPlaybackId;

    if (state.currentChunk >= state.book.total_chunks) {
        stopPlaying();
        showToast('Finished reading the book! 📚');
        return;
    }

    try {
        state.isGeneratingAudio = true;
        const chunk = state.book.chunks[state.currentChunk];
        // CAS: use content hash as stable key (falls back to index if no hash)
        const cacheKey = getAudioCacheKey(state.currentChunk);
        const resumeOffset = state.currentAudioSegment?.mode === 'web-audio' &&
            state.currentAudioSegment.chunkIndex === state.currentChunk
            ? state.currentAudioSegment.offset || 0
            : state.currentAudioSegment?.mode === 'media-element' &&
                state.currentAudioSegment.chunkIndex === state.currentChunk
                ? state.currentAudioSegment.offset || 0
                : 0;

        if (state.currentAudioSegment && state.currentAudioSegment.chunkIndex !== state.currentChunk) {
            if (state.currentAudioSegment.mode === 'web-audio') stopWebAudioSource();
            else {
                try { DOM.audio.pause(); } catch(e2) {}
                DOM.audio.currentTime = 0;
            }
        }

        if (!state.audioCache.has(cacheKey)) showAudioStatus('Generating audio...');

        const audioBlob = await generateAudio(chunk.start_idx, chunk.end_idx);
        const decoded = state.audioBufferCache.get(cacheKey) ||
            await decodeAudioBlob(cacheKey, audioBlob);
        hideAudioStatus();
        state.isGeneratingAudio = false;

        // CAS: verify we're still the active playback.
        if (state.audioPlaybackId !== thisPlaybackId || !state.isPlaying) {
            _log('[STREAM] playNextSegment superseded by newer operation');
            return;
        }

        if (!(decoded && canUseWebAudio() &&
            await playWebAudioChunk(state.currentChunk, cacheKey, decoded, thisPlaybackId, resumeOffset))) {
            await playMediaChunk(state.currentChunk, cacheKey, audioBlob, thisPlaybackId, resumeOffset);
        }

        highlightCurrentChunk();
        updateProgress();

        setTimeout(() => prefetchAudio(state.currentChunk + 1, 3), 0);

    } catch (error) {
        hideAudioStatus();
        state.isGeneratingAudio = false;

        // CAS: check if we're still the active playback.
        if (state.audioPlaybackId !== thisPlaybackId || !state.isPlaying) {
            _log('[STREAM] playNextSegment error, but superseded — ignoring');
            return;
        }

        const isAbortError = error?.message?.includes('aborted') || error?.name === 'AbortError';
        if (isAbortError) return; // Expected during navigation/stop.

        if (error?.name === 'AudioPlaybackError') {
            state.isPlaying = false;
            updatePlayButton();
            showToast('This audio segment could not be played. Tap play to retry.');
            return;
        }

        if (!state.hasShownErrorAlert && state.isPlaying) {
            state.hasShownErrorAlert = true;

            const errorMsg = error?.message?.includes('Connection refused') || error?.message?.includes('ECONNREFUSED')
                ? 'Cannot connect to TTS service. Please check if the service is running.'
                : error?.message?.includes('timeout') || error?.message?.includes('timed out')
                    ? 'Audio generation timed out. Please try again.'
                    : error?.message?.includes('Failed to fetch')
                        ? 'Network error. Please check your connection.'
                        : `Audio generation failed: ${error.message}`;

            alert(errorMsg);
        }

        state.isPlaying = false;
        updatePlayButton();
    }
}

async function generateAudio(startChar, endChar, useCache = true, forChunkIndex = null) {
    // CAS: find the chunk to get its content hash for stable caching
    let cacheKey;
    const chunkIndex = forChunkIndex !== null ? forChunkIndex : state.currentChunk;
    if (state.book?.chunks && chunkIndex !== undefined) {
        const chunk = state.book.chunks[chunkIndex];
        cacheKey = chunk?._content_hash || `idx-${chunkIndex}`;
    } else {
        cacheKey = `${startChar}-${endChar}`; // fallback
    }
    if (useCache && state.audioCache.has(cacheKey)) {
        logCache('Hit:', cacheKey);
        const cachedBlob = state.audioCache.get(cacheKey);
        await prepareAudio(cacheKey, cachedBlob);
        return cachedBlob;
    }

    const controller = new AbortController();
    state.inFlightControllers.add(controller);

    try {
        const headers = { 'Content-Type': 'application/json' };
        if (!useCache) headers['X-Background-Prefetch'] = '1';

        const res = await fetch(`${API_BASE}/stream/audio`, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify({
                ebook_path: EBOOK_PATH,
                start_char: startChar,
                end_char: endChar,
                model: state.settings.preferred_model || 'tts-1',
                voice: state.settings.preferred_voice || 'alloy',
                use_cached_audio: state.useCachedAudio
            })
        });

        if (!res.ok) throw new Error(`Audio generation failed: ${await res.text()}`);

        const audioBlob = await res.blob();
        state.audioCache.set(cacheKey, audioBlob);
        await prepareAudio(cacheKey, audioBlob);
        logCache(`Stored audio, cache size: ${state.audioCache.size}`);

        if (state.audioCache.size > CACHE.MAX_SIZE) {
            cleanupAudioCache(state.currentChunk);
        }

        return audioBlob;
    } catch (error) {
        const isAbort = error?.name === 'AbortError' || error.message?.toLowerCase().includes('aborted');
        if (!isAbort) logError('Audio generation error', error);
        throw error;
    } finally {
        state.inFlightControllers.delete(controller);
    }
}

function cleanupAudioCache(centerChunkIndex) {
    const minKeep = Math.max(0, centerChunkIndex - 5);
    const maxKeep = Math.min(state.book.total_chunks - 1, centerChunkIndex + 10);

    // CAS: use content hash for eviction decisions when available
    const chunkMap = new Map();
    state.book.chunks.forEach((chunk, idx) => {
        if (chunk._content_hash) {
            chunkMap.set(chunk._content_hash, idx);
        } else {
            chunkMap.set(`idx-${idx}`, idx);
        }
    });

    for (const [key] of state.audioCache) {
        const chunkIndex = chunkMap.get(key);
        if (chunkIndex !== undefined && (chunkIndex < minKeep || chunkIndex > maxKeep)) {
            state.audioCache.delete(key);
            state.audioBufferCache.delete(key);
            state.audioDecodeInFlight.delete(key);
            revokeMediaPrefetch(key);
            logCache(`Evicted chunk ${chunkIndex} (keeping ${minKeep}-${maxKeep})`);
        }
    }
}

function prefetchAudio(startChunkIndex, count = CACHE.SIZE) {
    if (!state.book || !state.isPlaying) return;  // Don't prefetch when not playing.

    for (let i = 0; i < count; i++) {
        const chunkIndex = startChunkIndex + i;
        if (chunkIndex >= state.book.total_chunks) break;

        const chunk = state.book.chunks[chunkIndex];
        // CAS: use content hash as stable key (falls back to index if no hash)
        const cacheKey = chunk._content_hash || `idx-${chunkIndex}`;

        if (state.audioCache.has(cacheKey) || state.prefetchInFlight.has(cacheKey)) {
            if (state.audioCache.has(cacheKey)) {
                prepareAudio(cacheKey, state.audioCache.get(cacheKey)).catch(error => {
                    logError(`Audio prefetch preparation failed for ${cacheKey}`, error);
                });
            }
            continue;
        }
        if (state.prefetchInFlight.size >= CACHE.CONCURRENCY) break;

        state.prefetchInFlight.add(cacheKey);
        generateAudio(chunk.start_idx, chunk.end_idx, false, chunkIndex)
            .then(() => state.prefetchInFlight.delete(cacheKey))
            .catch(() => state.prefetchInFlight.delete(cacheKey));
    }

    for (let i = 1; i <= 2; i++) {
        const chunkIndex = state.currentChunk - i;
        if (chunkIndex < 0 || state.prefetchInFlight.size >= CACHE.CONCURRENCY) break;

        const chunk = state.book.chunks[chunkIndex];
        // CAS: use content hash as stable key (falls back to index if no hash)
        const cacheKey = chunk._content_hash || `idx-${chunkIndex}`;

        if (!state.audioCache.has(cacheKey) && !state.prefetchInFlight.has(cacheKey)) {
            state.prefetchInFlight.add(cacheKey);
            generateAudio(chunk.start_idx, chunk.end_idx, false, chunkIndex)
                .then(() => state.prefetchInFlight.delete(cacheKey))
                .catch(() => state.prefetchInFlight.delete(cacheKey));
        }
    }
}

// ========== CONTROLS (audio-related) ==========
function togglePlay() {
    if (state.isPlaying) {
        pausePlaying();
    } else {
        startPlaying();
    }
}

function changeSpeed() {
    const audio = DOM.audio;
    if (audio) {
        audio.playbackRate = parseFloat(DOM.speedControl.value);
    }
    if (state.currentAudioSegment?.mode === 'web-audio') {
        const rate = parseFloat(DOM.speedControl.value);
        state.currentAudioSegment.source.playbackRate.value = rate;
        state.currentAudioSegment.playbackRate = rate;
    }
    updateProgress();
}

function clearAudioCache() {
    if (!confirm('Clear all cached audio for this book?')) return;

    fetch(`${API_BASE}/stream/clear-cache`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ebook_path: EBOOK_PATH })
    })
    .then(() => {
        clearInMemoryAudioCaches();
        showToast('Cache cleared');
        refreshCacheStatus();
    })
    .catch(err => {
        showToast('Error clearing cache: ' + err.message);
        console.error('Cache clear error:', err);
    });
}

function clearInMemoryAudioCaches() {
    state.audioCache.clear();
    state.audioBufferCache.clear();
    state.audioDecodeInFlight.clear();
    for (const key of Array.from(state.mediaPrefetchCache.keys())) revokeMediaPrefetch(key);
}

function skipAudioGeneration() {
    state.isGeneratingAudio = false;
    hideAudioStatus();
    showToast('Audio generation skipped');
}
