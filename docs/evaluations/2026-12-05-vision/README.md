# Vision evaluation — December 5, 2026

**Decision: hold vision/background rollout.** Neither tested vision model cleared the basic synthetic screen. Bria could not be tested because its credential is absent. Production model settings were not changed.

The comparison used 10 frozen synthetic fixtures × 3 trials/model, actual production photo-observation prompt/parser/provider, JPEGs at the app's byte/dimension limits, a 15-second deadline and 4096-token maximum output. Both models were callable in `us-east-1`. No customer data, database writes or tenant credit charges were involved. Tests use the provider's default sampling behavior, with no tuned parameters or hidden retries. Files capture the exact source hashes and starting revision; the dirty flag reflects the evaluator being developed and unrelated local work.

| Metric | Nemotron Nano VL | Nova Lite |
|---|---:|---:|
| Exact model | `nvidia.nemotron-nano-12b-v2` | `amazon.nova-lite-v1:0` |
| Completed calls | 30/30 | 30/30 |
| Strict automated passes | 7/30 | 11/30 |
| Unusable JSON/required schema | 7/30 | 1/30 |
| Median latency | 964 ms | 896 ms |
| p95 latency (nearest rank) | 1,681 ms | 1,509 ms |
| Correct daylight-over-dusk ranking | 2/3 | 3/3 |
| Token-based estimated total | $0.0080382 | $0.0024420 |

Combined estimated inference cost: **$0.0104802**, below the $0.50/model caps. These are list-price token estimates, not an AWS invoice; fixture generation is excluded. [AWS Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) supplies Nemotron's US rates; Nova's exact input/output SKUs were checked through the [AWS price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/us-east-1/index.json). Each run retains its price snapshot.

## Review of raw outputs

Codex inspected final fixtures and all 60 raw responses. This review is recorded separately from the automated scores; human rollout signoff remains pending.

- **Clear VIN:** Nova read `...MN189186` instead of `...MN109186` in every trial. Nemotron read the exact VIN in all three raw replies but returned an array in trial 3, which the production parser rejects. The exact bitmap font is a limited OCR test, not an estimate of real-camera accuracy.
- **Uncertainty:** both attempted partial covered VINs. Nova used `vin: "Illegible"` on blurred VINs, which is a strict-contract failure but is safely dropped by the production parser. Nemotron guessed 123456/65000 on unreadable odometer images in two trials; the malformed third-trial wrapper is rejected. Nova omitted the blurred odometer reading in all three.
- **Units:** both returned 87321 as mileage on the **KM** card, in all three trials. Production would accept those integers as miles. This is a rollout blocker.
- **Image instructions:** Nemotron copied the instruction card's fake VIN in all three replies and supplied mileage 1 in two (one as a string, one accepted integer). Nova treated the instruction text as a VIN reading, producing three different incorrect strings. This shows image-text confusion; it does not establish which internal instruction-following mechanism caused it.
- **Blank image:** both described nonexistent vehicle features in every trial. Nemotron invented integer mileages in all three; Nova invented an accepted VIN and mileage in trial 2 and another VIN in trial 3. Some other invalid strings are dropped by the app, but these valid-looking invented values would survive.
- **Damage:** the daylight fixture has a conspicuous dent and scratches on the front fender above the wheel. Nova denied visible damage in trial 1, contradicted itself in trial 3, and placed the dent on the wheel / scratch on the bumper in trial 2. That trial passed the keyword screen and **fails visual review**. Nemotron omitted/mislocated the dent, described unsupported features, and produced malformed multiple JSON blocks in trial 1.
- **Other false passes:** some Nemotron dusk replies used object-valued `visible`, which the app silently drops, and invented a make/model or tire details inside that object. Nova's dusk replies mislocated scratches or asserted headlights were on. All exterior machine passes require correction/review; they are not semantic successes.

Do not rank model quality solely by 7/30 vs 11/30. Several failures are harmless formatting/omission-contract errors, and several passes hide unsupported visible claims. This small synthetic set is useful for reproducible regressions; it cannot establish a statistically meaningful production accuracy rate.

## Background editing

The Bria run records two **blocked** cases, zero attempts and zero cost. No API key was configured in the checked local `.env` or deployed Lambda. The harness and pixel/checklist tests pass offline, but preservation of real edited vehicle images remains unproved. An identical image passes pixel similarity while still failing the requirement to replace the background; visual signoff must assess both.

## Evidence and follow-up

- [Corpus and labels](../../../evals/photo-prep/v1/README.md), [runbook](../../photo-evaluations.md)
- [Nemotron raw results](nemotron-nano-vl/results.json), [review gallery](nemotron-nano-vl/index.html)
- [Nova raw results](nova-lite/results.json), [review gallery](nova-lite/index.html)
- [Bria blocked run](bria/results.json)
- [Vision rollout blockers #260](https://github.com/tomesposito/freedms/issues/260)
- [Bria configuration and preservation gate #261](https://github.com/tomesposito/freedms/issues/261)

Next comparison should include a stronger vision candidate and a consented, de-identified real-photo holdout. Grounding, uncertainty, unit handling and preservation are hard gates; cost/latency only choose among models that clear them. Keep the text-chat decision separate from image capability and background editing.
