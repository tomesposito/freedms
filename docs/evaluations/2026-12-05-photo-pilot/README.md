# Limited photo-prep pilot — pre-release verification

This follows the [stronger-model comparison](../2026-12-05-strong-vision/README.md). The pilot uses Opus 4.6 for photo prep, retains the existing chat model and 3-credit photo rate, withholds AI damage suggestions, and leaves background replacement unconfigured. Inventory changes still require dealer approval; VIN comparison never overwrites the VIN.

## Full workflow

The production handler, photo provider, billing code, memory repositories and memory document store were exercised together with real Bedrock calls. The isolated fixture included clear VIN/miles cards, daylight and dusk exteriors, a KM card, and one unavailable photo. No customer data was written.

- Five successful photos consumed 15 credits. The unavailable sixth photo consumed none. Included listing drafting added provider usage without another credit charge.
- VIN and miles readings were exact; the KM card did not become an integer mileage suggestion. Daylight ranked ahead of dusk.
- Running photo prep left the vehicle unchanged. Explicit approval saved the selected order, mileage, description and derivative. A repeated approval with the old version was rejected.
- Another workspace could neither run the skill nor apply the approval to the fixture. Its ledger remained empty.
- Damage and background suggestions were absent.

An initial verification fixture incorrectly reused a display-size image for the smaller derivative slots; the application correctly rejected it. The fixture was corrected to meet the actual byte limits. The successful full workflow completed in about 18 seconds including an additional image check.

The first full run exposed OCR/dealer notes leaking into listing drafts. The implementation now supplies only exterior/interior observations to the drafting step, retains record mileage/identity as authoritative, and requests plain shopper-facing text. A regression test covers exclusion of OCR and unrelated image instructions. Revised live drafts omitted the OCR discussion and Markdown. Dealer review remains necessary: output is model-generated and can include observed details beyond the requested color/body-shape summary.

## Real exterior check

A separate image already used by the demo inventory was tested after prompt changes were frozen: the [Wikimedia Honda CR-V exterior](https://commons.wikimedia.org/wiki/File:2020_Honda_CR-V_EX-L_(facelift),_front_11.30.21.jpg). The model classified it as an exterior, described the white SUV and visible surroundings, and omitted VIN/mileage. The source image and full private verification outputs were not committed. This is one exterior check, not a real-camera OCR holdout or a production-accuracy estimate. Broader OCR/lighting coverage remains in [#260](https://github.com/tomesposito/freedms/issues/260).

## Release checks

The local full build and all 923 tests passed. CloudFormation preparation caught unsupported `Fn::Join` calls in the new model-pairing Rules before any live resource change. The rules now use supported list functions, and the template test rejects unsupported rule intrinsics. That deployment blocker is tracked in [#264](https://github.com/tomesposito/freedms/issues/264).

Before promotion, the operator must verify the actual Lambda role against the exact Opus profile/model ARNs, repeat the full workflow under that role, and update the private infrastructure/configuration baseline under the durable release lock. Normal CI, attestation, approval, preflight and deployment checks still apply. Final deployment evidence belongs in the release record and linked issue updates; this document records the pre-release checks.
