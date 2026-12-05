# Reusable photo evaluations

Photo understanding and background replacement are separate evaluations. Neither the existing mocked workflow tests nor a successful HTTP call proves image quality. The first frozen corpus and live results are in [`evals/photo-prep/v1`](../evals/photo-prep/v1/README.md) and [the December 5 report](evaluations/2026-12-05-vision/README.md).

The [stronger-model follow-up](evaluations/2026-12-05-strong-vision/README.md) compares Sonnet/Opus 4.6, records account restrictions for newer candidates, and reruns Opus with clearer observation instructions. Opus is the next limited-pilot candidate; damage inspection remains unqualified. Existing 3-credit photo pricing is sufficient for the measured observation costs.

## Run without spending

Use the repository's supported Node version and installed dependencies:

```sh
npm run eval:photos
npm test
```

The default `check` mode validates all JPEGs, checks their frozen hashes, and enforces the production size envelope. Normal CI runs the scorer, fixture and preservation regression tests through `npm test`. It never calls paid providers.

## Compare a vision model

```sh
npm run eval:photos -- --mode vision --live \
  --model nvidia.nemotron-nano-12b-v2 --region us-east-1 \
  --repeat 3 --max-cost-usd 0.50 --out .pilot/photo-nemotron-new-run

npm run eval:photos -- --mode vision --live \
  --model amazon.nova-lite-v1:0 --region us-east-1 \
  --repeat 3 --max-cost-usd 0.50 --out .pilot/photo-nova-new-run

npm run eval:photos -- --mode vision --live \
  --model global.anthropic.claude-opus-4-6-v1 --region us-east-1 \
  --repeat 3 --max-cost-usd 8 --out .pilot/photo-opus-new-run
```

Every output directory must be new; prior evidence is never overwritten. Both model identifiers were callable with the operator's AWS CLI credentials on December 5, 2026. That does not establish the deployed Lambda role's permission. This runner uses the **actual production provider, observation prompt, parser, JPEG format, 15-second call deadline and 4096-token output cap**, with no tools. It runs only the single-photo observation step. Full multi-image workflow, description drafting, suggestion application, IAM and tenant credit settlement are separate integration gates.

Each run saves input manifest and prompt hashes, source hashes, starting Git revision/dirty flag, exact model/region, raw responses, provider status/stop reason, token usage, latency, cost estimates, strict automated checks, ranking pairs, an HTML gallery and a review template. A failed call keeps its full reservation; missing/unsupported usage is an unknown cost, not zero. Reservations conservatively allow one million input tokens at the highest configured input/cache rate plus the output cap. This can require a several-dollar cap for Claude even when the actual run costs cents. A reservation is not an invoice charge. Calls are sequential within a run, with no SDK retries. Caps apply per process; they do not aggregate concurrent runs or fixture-generation costs.

To add another model, first verify its current AWS availability, supported image/Converse API, exact regional price, context/output bounds and caching costs. Add an exact entry in `visionPrice`; unknown IDs/regions refuse paid calls. Recheck listed pricing before future comparisons. Never infer a price from a similar model name. Do not alter production model configuration while running evaluations.

An ACTIVE inference profile or positive availability metadata is insufficient proof of account access. Require an actual invocation. Newer candidate entitlement failures are tracked in [#263](https://github.com/tomesposito/freedms/issues/263).

Interpret scores carefully. Exact VIN/mileage and omission checks examine raw fields so the tolerant app parser cannot hide a guessed reading. Strings such as `"Illegible"` fail the strict omission contract even though the app safely drops them. Conversely, matching damage keywords can still describe the wrong location or deny damage. Read the raw output and inspect the image. A machine pass remains **pending review**, not a recommendation.

## Evaluate background replacement

Supply `FREEDMS_BRIA_API_KEY` through the existing local secret/environment flow, never through a CLI argument or committed file. If the key is absent, the run records blocked cases and makes no calls.

```sh
npm run eval:photos -- --mode background --live \
  --max-cost-usd 0.10 --out .pilot/photo-background-new-run
```

This invokes the real Bria adapter, including its production prompt, Fibo 2 mode, polling, result validation, JPEG encoding and a 40-second work deadline. It performs no tenant writes and consumes no dealership credits. The baseline list-price reservation is $0.032 per attempt, verified against [Bria's API catalog](https://platform.bria.ai/api-building-blocks) on December 5, 2026; failed calls remain reserved and billing may be unknown.

Open `index.html` to inspect before/after pairs. Record evidence in a separate reviewed copy of `review.json`; preserve the original run. Require all eight checks: body, wheels, windows, reflections, damage, geometry, edges and background. Original dents and scratches must remain, wheel spokes must match, and reflections must not be repainted. Pixel difference screens only draw attention to changes; even an identical output fails the intended edit if the background did not change. Do not substitute a model judge for visual signoff.

The checked-in blocked run is not Bria quality evidence. Track credential setup and live preservation testing in [#261](https://github.com/tomesposito/freedms/issues/261), and vision rollout failures in [#260](https://github.com/tomesposito/freedms/issues/260).
