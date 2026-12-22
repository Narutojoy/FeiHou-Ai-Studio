# FeiHou 3.9.0 — H3-tela Pika 5+1 v11 patch

This patch is based on the complete v10 Pika 5+1 patch.

## Integration

- Replaces the complete storyboard-processing and prompt-composition block in `app/static/js/canvas-pack-nodes.js` with the exact v7 implementation, from `boardLayoutOf()` through the helpers immediately before `boardEffective()`.
- Keeps the v10 Pika Flex K6 5+1 / Latent second-pass controls and related backend implementation.
- Keeps the v10 smart-canvas UI, durable generation backend, and tela add-on files unchanged.
- Does not include the v9 monochrome prompt-normalization helper.

## Verification

The integrated storyboard block is compared byte-for-byte with the v7 source block. Pika Flex and Latent-upscaler markers are retained in the v11 canvas-pack file.

This is a source patch directory; it is not a rebuilt Windows installer or release archive.
