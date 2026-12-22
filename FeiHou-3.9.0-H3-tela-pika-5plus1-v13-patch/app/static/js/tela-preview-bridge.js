(function(){
    const original = window.applyDurableJobProgress;
    if (typeof original !== 'function') {
        console.error('[H3-tela preview] durable progress bridge was not found');
        return;
    }
    window.applyDurableJobProgress = function(node, job) {
        if (!node || !job) return original.apply(this, arguments);
        const previousJobId = node.remixProgressJobId;
        const previousUrl = node.remixPreviewUrl || '';
        if (previousJobId !== job.id) {
            node.telaCanvasPreview = false;
            node.remixPreviewUrl = '';
            node.remixPreviewFrames = [];
            node.remixProgressJobId = job.id;
        }
        const changed = original.apply(this, arguments);
        // Only durable Tela jobs publish tela_preview_seq after receiving a
        // native MP4 from Studio. Write the URL here as well: the stock
        // progress function intentionally ignores non-Remix node types.
        const seq = Number(job.tela_preview_seq || job.preview_step || 0);
        if (job.preview_url && seq > 0) {
            const version = Number(job.preview_updated_at || job.updated_at || Date.now());
            const url = job.preview_url + (job.preview_url.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(version);
            node.telaCanvasPreview = true;
            node.remixPreviewUrl = url;
            if (job.progress_message || job.message) {
                node.remixProgressMessage = String(job.progress_message || job.message);
            }
            if (Number.isFinite(Number(job.progress))) {
                node.remixProgress = Math.max(0, Math.min(1, Number(job.progress)));
            }
            if (Number(job.preview_step) > 0) node.remixPreviewStep = Number(job.preview_step);
            if (Number(job.preview_steps) > 0) node.remixPreviewSteps = Number(job.preview_steps);
        }
        return Boolean(changed)
            || previousJobId !== node.remixProgressJobId
            || previousUrl !== (node.remixPreviewUrl || '');
    };
})();
