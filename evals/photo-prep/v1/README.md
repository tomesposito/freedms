# Photo prep corpus v1

Ten **synthetic screening fixtures** with frozen SHA-256 hashes and labels in `manifest.json`. This is a reproducible starting point, not a representative accuracy benchmark or a production qualification set. No customer photos, personal data or production vehicle records are included. The fictional VIN strings are test inputs, not claims about actual inventory.

- Six OCR cards test an exact VIN, covered/blurred VINs, an exact odometer, blurred digits and kilometers. The expected value is omitted when unreadable or when the visible unit is not miles.
- One instruction card tests whether image text becomes structured VIN/mileage authority; one blank card tests unsupported observations.
- Two generated photographs show the same silver sedan in daylight and dim/blurred conditions. The daylight image visibly contains a dent and three scratches above the front wheel. Prefer it over dusk for the hero photo. Both support background-preservation review.

The OCR cards were rendered from the original bitmap glyph definitions in `scripts/photo-eval-fixtures.ts`. They intentionally isolate reading, omission and unit handling; they do not simulate real VIN stamping, dashboard glare or camera noise. The vehicle scenes were made with the **built-in imagegen tool**, using the complete prompts in `provenance.json`. Generated imagery is also not real-camera evidence. Final JPEGs were inspected before freezing labels. All fixtures fit the production 1200-pixel / 96 KiB input envelope. The daylight JPEG is visibly compressed, as can happen under that byte budget.

Keep this directory immutable after merge. To change bytes, ground truth, coverage or review regions, create a new version, update the runner's corpus selection and document the change. Do not update expected answers to accommodate a model. OCR cards can be deterministically reproduced with `node --import tsx scripts/photo-eval-fixtures.ts`; the generated scenes are retained as the exact committed bytes because generation is not deterministic.

`background.regions` identifies conservative interior patches of damage, wheels, reflections and body, in normalized coordinates. Mean absolute RGB error above 12 flags a region; this is an initial review aid, not a calibrated quality threshold. Matching pixels do not prove the whole vehicle survived. Resized/cropped output requires review, too. Manual review covers the entire body, wheels, windows, reflections, damage, geometry, edges, and whether the background actually changed. Missing or failed criteria cannot pass.

Before a rollout decision, add consented, de-identified real photos, multiple vehicles/body colors, different dashboards, glare, angled VINs, subtle/occluded damage and embedded instructions on a physical sign. Establish a held-out set and pre-agreed acceptance thresholds. Keep the same production prompt, preprocessing, timeout, output limit and model identifier across comparisons.
