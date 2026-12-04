# Brand asset provenance

`public/luna-lux-logo.webp` is a byte-for-byte copy of the existing horizontal Luna & Lux logo used by the current Shopify storefront. It was retrieved through the read-only Shopify Admin API from theme `Luna & Lux • YouTube + TikTok`, asset `assets/ll-logo.webp`, on December 4, 2026 (UTC).

- Original format: WebP with alpha transparency (RGBA).
- Intrinsic dimensions: 1600 × 533 pixels.
- Size: 126,300 bytes.
- Appearance: black brushstroke Luna & Lux lettering/crown with pink ampersand and underline.
- SHA-256: `81f77afbfcc1785070a5afadad4749e3ef6253858675d974cf401b73776c5ff5`.

The live header configuration has no custom image-picker override, so its `assets/ll-logo.webp` fallback is the current header logo. The same asset is referenced by the storefront story section. No artwork was generated, redrawn, recolored, cropped, or stretched.

Use the asset on a light background. Preserve its original aspect ratio with `height: auto` (for example, `width: 210px; max-width: 100%; height: auto`). Use an accessible image description such as `alt="Luna & Lux"`. The file is bundled locally so the affiliate portal does not depend on a Shopify CDN URL for its logo.
