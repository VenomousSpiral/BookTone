// Active download controls and server cache status for the stream page.

/** Refresh the Active Downloads section in the settings modal. */
function refreshStreamActiveDownloads() {
    const sectionEl = document.getElementById('streamActiveDownloadsSection');
    const contentEl = document.getElementById('streamDownloadsContent');
    if (!sectionEl || !contentEl) return;

    fetch(`${API_BASE}/stream/active-downloads`)
        .then(response => response.json())
        .then(data => {
            const relevantJobs = (data.jobs || []).filter(
                job => job.ebook_path === EBOOK_PATH &&
                    ['pending', 'converting'].includes(job.status)
            );

            if (relevantJobs.length === 0) {
                sectionEl.style.display = 'none';
                return;
            }

            sectionEl.style.display = 'block';
            contentEl.innerHTML = relevantJobs.map(job => {
                const progress = job.progress_pct || 0;
                const icon = job.status === 'pending' ? '\u23F8\uFE0F' : '\uD83D\uDD25';
                return `
                    <div style="margin-bottom: 10px; padding: 12px; background: rgba(255,255,255,0.03); border-radius: 6px;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                            <span style="font-weight: bold; font-size: 13px;">${icon} ${job.format_type.toUpperCase()}</span>
                            <button onclick="cancelStreamDownload('${escAttr(job.job_id)}')" class="btn btn-danger"
                                    style="padding: 2px 8px; font-size: 10px;">\u2715</button>
                        </div>
                        <div style="background: var(--bg-tertiary); border-radius: 3px; height: 6px; overflow: hidden; margin-bottom: 4px;">
                            <div style="height: 100%; width: ${progress}%; background: linear-gradient(90deg, #ff950a, #ff6b00); transition: width 0.3s;"></div>
                        </div>
                        <div style="display: flex; justify-content: space-between; font-size: 11px; color: var(--text-secondary);">
                            <span>${esc(job.message || 'Starting...')}</span>
                            <span>${progress}%</span>
                        </div>
                    </div>
                `;
            }).join('');
        })
        .catch(error => {
            console.error('[STREAM DOWNLOADS] Failed to refresh active downloads:', error);
            sectionEl.style.display = 'none';
        });
}

/** Cancel a download from the stream settings modal. */
async function cancelStreamDownload(jobId) {
    try {
        const response = await fetch(`${API_BASE}/stream/download-cancel/${encodeURIComponent(jobId)}`, {
            method: 'POST'
        });
        if (!response.ok) throw new Error('Failed to cancel download');

        showToast('Download cancelled');
        refreshStreamActiveDownloads();
    } catch (error) {
        console.error('[CANCEL STREAM] Error:', error);
        showToast('Failed to cancel', true);
    }
}

/** Refresh cached-audio status in the settings modal. */
async function refreshCacheStatus() {
    const contentEl = document.getElementById('cacheStatusContent');
    const actionsEl = document.getElementById('cacheActions');
    if (!contentEl) return;

    contentEl.innerHTML = '<span style="color:#888;">Loading...</span>';

    try {
        const response = await fetch(
            `${API_BASE}/stream/cache-status?ebook_path=${encodeURIComponent(EBOOK_PATH)}`
        );
        if (!response.ok) throw new Error('Failed to load cache status');

        const data = await response.json();
        if (!data.has_cache || data.cached_chunks === 0) {
            contentEl.innerHTML = '<span style="color:#888;">No cached audio for this book</span>';
            if (actionsEl) actionsEl.style.display = 'none';
            return;
        }

        let html = `<div style="margin-bottom:6px;"><strong>${data.cached_chunks}</strong> cached audio segments (${data.total_size_mb} MB)</div>`;
        if (data.model_voice_caches?.length) {
            html += '<div style="font-size:12px; color:#666;">';
            data.model_voice_caches.forEach(cache => {
                html += `<div style="margin:2px 0;">• ${esc(cache.model)}/${esc(cache.voice)}: ${cache.files} files (${cache.size_mb} MB)</div>`;
            });
            html += '</div>';
        }

        contentEl.innerHTML = html;
        if (actionsEl) actionsEl.style.display = 'block';
    } catch (error) {
        contentEl.innerHTML = '<span style="color:#f44;">Error loading cache status</span>';
        console.error('Cache status error:', error);
    }
}

window.refreshStreamActiveDownloads = refreshStreamActiveDownloads;
window.cancelStreamDownload = cancelStreamDownload;
