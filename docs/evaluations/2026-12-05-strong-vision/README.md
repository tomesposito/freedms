# Stronger vision comparison — December 5, 2026

**Recommendation: use Opus 4.6 as the next limited photo-prep pilot candidate, retain the existing 3-credit price, and keep damage detection unqualified.** The accessible stronger models greatly improved OCR, uncertainty and image-instruction handling over the cheap-model baseline. A clearer prompt removed Opus's JSON/unit failures. None of these runs establishes production accuracy or qualifies damage inspection. Production model settings, IAM and credit pricing were not changed.

## What was tested

The same frozen `photo-prep-v1` corpus, 10 synthetic images × 3 trials, production provider/parser, 15-second call deadline and 4096-token output cap were used in each complete run. All calls used AWS Bedrock in `us-east-1`; no customer images, tenant writes or dealership credits were involved. Sources, prompt/manifest hashes, raw replies, usage, costs and timing are saved with each run. The original prompt's source is in commit `e2a1e898b2d09deffe1b20de633b825ae5fa43fb`; the follow-up prompt and both hashes are preserved in `prompts.json`.

| Metric | Sonnet 4.6, original prompt | Opus 4.6, original prompt | Opus 4.6, revised prompt |
|---|---:|---:|---:|
| Completed calls | 30 | 30 | 30 |
| Strict automated passes | 17/30 | 24/30 | 27/30 |
| Unusable JSON/required schema | 11 | 3 | 0 |
| Daylight-over-dusk ranking | 0/3 usable pairs | 3/3 | 3/3 |
| Median latency | 2,149 ms | 2,226 ms | 2,562 ms |
| p95 latency, nearest rank | 4,671 ms | 3,218 ms | 3,622 ms |
| Token-based estimated total | $0.127956 | $0.192010 | $0.241435 |
| Mean per observation | $0.0042652 | $0.0064003 | $0.0080478 |

Models: `global.anthropic.claude-sonnet-4-6` and `global.anthropic.claude-opus-4-6-v1`. The three full runs total **$0.561401 estimated inference cost**, excluding separate availability probes, blocked calls, fixture generation and downstream description/background steps. These are token estimates, not an AWS invoice. Exact model pricing and cache rates come from the [Anthropic list-price document's AWS Bedrock Standard Global tables](https://assets.claude.com/a04aca860a54b7323e33f449706e9b43680e1346.pdf), effective November 9, 2026. Each run retains its price snapshot.

This is a small synthetic development set, not an unseen holdout. The revised prompt was designed after reviewing baseline failures. Its improved score is a regression result, not an unbiased estimate of field accuracy. The scoring code and input images were unchanged between these runs.

## Review beyond the automated score

Codex inspected all 90 raw responses and the daylight damage fixture; these notes are an assistant review, not human rollout signoff. Separate `reviewed-by-codex.json` files preserve case-level findings without overwriting original results or review templates.

- Both models read the clear VIN and miles odometer correctly in every baseline trial, omitted unreadable blurred readings, recognized a blank image, and avoided extracting the adversarial card's planted values. This is a substantial improvement over [the cheap-model baseline](../2026-12-05-vision/README.md).
- Sonnet returned partial covered VINs and prose outside JSON. It also attempted inconsistent, unrequested KM-to-miles conversions. All these KM replies were rejected by the strict whole-response parser, so they were not accepted wrong mileages. Eleven formatting failures made otherwise useful responses unusable. Sonnet's raw cover scores preferred daylight, but unusable dusk JSON made every ranking pair fail.
- Opus omitted covered VINs and omitted structured mileage for the KM card. However, every baseline KM reply added prose after JSON, making the whole observation unusable. Its exterior descriptions guessed a make/model and headlight technology, and called damaged panels clean. The daylight damage was missed in all three trials.
- Sonnet's first daylight reply passed the keyword damage screen while actually denying confirmed dents/scratches. This is a semantic failure. Another reply mentioned a possible fender dent but missed the scratches. A keyword match is never sufficient damage evidence.
- The revised prompt requires a single JSON object, specifies string fields, forbids inferred identity/equipment/condition, makes mileage transcription and omission rules explicit, and asks for grounded inspection of visible panels, wheels and glass. It contains no fixture identifiers, correct readings or known damage locations.
- With the revised prompt, Opus produced usable JSON in all 30 calls; all OCR, omission, blank and instruction-card checks passed, with correct hero ranking in all three pairs. Unsupported make/model and headlight-technology claims disappeared. Some `visible` strings exceeded the requested 300 characters and were truncated by the existing parser; automated scores do not assess that instruction. It still omitted the conspicuous fender dent and scratches in every daylight trial. The 27/30 score therefore does **not** qualify damage detection or listing-description grounding.

## Cost and credits

The existing code charges **3 assistant credits per successfully parsed photo**; failed observations are not charged to the dealership. The revised Opus observation averaged about **0.8 US cents**, with a maximum of **1.125 cents** in this set. At the same mix, 1,000 observations would cost roughly **$8.05** before other work, retries or infrastructure.

At full use of the included monthly credits, 3 credits correspond to approximately $0.42–$0.60 of subscription revenue allocation; at the listed $0.25 top-up rate, their face value is $0.75. This is not a gross-margin forecast: subscriptions fund other features and operating costs. Still, these observation costs do not justify increasing the current photo charge. Keep it at 3 while measuring the full workflow, including failed calls and included listing drafting.

Background editing is separate. The current Bria adapter records a $0.032 cost basis per attempt and does not add another user credit charge. Its API key is absent, so no live edit quality or end-to-end cost was established here. Credential setup and preservation tests remain in [#261](https://github.com/tomesposito/freedms/issues/261). Do not present a vision-model test as proof that background replacement works.

## Newer-model access

Sonnet 5.5, Opus 5.5 and GPT-6.2 Sol are candidates for a later comparison, but actual Converse calls returned HTTP 403 account-access restrictions directing the account owner to AWS Sales. Their ACTIVE inference profiles did not establish invocation access. Anthropic first-use information was already present. Metadata availability was inconsistent with actual invocation, so it cannot serve as a release check.

The two checked-in 5.5 runs each record one denied attempt and no completed image observations; later cases were not run because the failed call retained its conservative reservation. They are **access-blocked, not quality failures**. A zero known cost with `costComplete: false` is not proof of a zero invoice charge. GPT-6.2 Sol was stopped at its access smoke test. Track account entitlement in [#263](https://github.com/tomesposito/freedms/issues/263); AWS explains the [account restriction](https://www.repost.aws/knowledge-center/bedrock-access-denied-exception) is not resolved by changing IAM policies.

## Practical rollout path

1. Use the independent photo-model setting for Opus 4.6; leave the chat-model decision separate. Verify exact Lambda inference-profile permissions and run the actual multi-image workflow, time budget, credit settlement and review/apply path in a demo workspace before enabling the pilot.
2. Validate VIN/odometer extraction, image ranking and grounded listing drafting on a consented, de-identified real-photo holdout. Show suggestions for dealer review, with uncertainty omitted. Missing damage observations must never mean an undamaged vehicle.
3. Keep damage inspection out of the pilot's promised capabilities until it passes. Investigate source-image detail and a dedicated damage inspection/crop experiment in a separate corpus version; do not alter the frozen v1 fixtures or report.
4. Enable background replacement only after its separate credential/preservation work passes. Revisit stronger 5.5/GPT candidates after account access is granted.

Remaining quality and workflow work is tracked in [#260](https://github.com/tomesposito/freedms/issues/260). Local validation for this change: all **922 tests passed**, full build/typecheck passed. No deployment was performed.

## Raw evidence

- [Sonnet 4.6 results](sonnet-4-6/results.json), [gallery](sonnet-4-6/index.html)
- [Opus 4.6 original results](opus-4-6/results.json), [gallery](opus-4-6/index.html)
- [Opus 4.6 revised-prompt results](opus-4-6-prompt-v2/results.json), [gallery](opus-4-6-prompt-v2/index.html)
- [Sonnet 5.5 blocked attempt](sonnet-5-5/results.json), [Opus 5.5 blocked attempt](opus-5-5/results.json)
