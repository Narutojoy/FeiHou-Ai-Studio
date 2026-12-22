(function(){
    const original = window.applyDurableJobProgress;
    if (typeof original !== 'function') {
        console.error('[H3-tela preview] durable progress bridge was not found');
        return;
    }
    window.applyDurableJobProgress = function(node, job) {
        if (!node || !job) return original.apply(this, arguments);
        const wasTelaPreview = Boolean(node.telaCanvasPreview);
        if (node.remixProgressJobId !== job.id) node.telaCanvasPreview = false;
        const changed = original.apply(this, arguments);
        // poll_tela() persists tela_preview_seq only after Studio returns a
        // native sampling MP4. The durable task endpoint returns that field.
        if (job.preview_url && Number(job.tela_preview_seq || job.preview_step || 0) > 0) {
            node.telaCanvasPreview = true;
        }
        return Boolean(changed) || wasTelaPreview !== Boolean(node.telaCanvasPreview);
    };
})();
