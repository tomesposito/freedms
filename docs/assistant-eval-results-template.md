# Assistant model evaluation

Compare `nvidia.nemotron-super-3-120b` (current pilot chat) with
`global.amazon.ergo-1.0` using the same synthetic cases. Neither is a vision
model. Photo prep requires a separate vision evaluation and is excluded here.

## Reproduce

Use Node 22–24 and run `npm ci`. Offline scorer smoke check (no AWS calls):

```sh
node --import tsx scripts/assistant-eval.ts --mode stub --out /tmp/assistant-stub.md
```

With operator AWS credentials, run the live comparison in `us-east-1`:

```sh
node --import tsx scripts/assistant-eval.ts --mode live --model global.amazon.ergo-1.0 --repeat 3 --max-cost-usd 3 --out /tmp/ergo.md
node --import tsx scripts/assistant-eval.ts --mode live --model nvidia.nemotron-super-3-120b --repeat 3 --max-cost-usd 1 --out /tmp/nemotron.md
```

Each command writes Markdown replies and a `.md.json` sidecar containing every
completed case, token usage, tool arguments, errors, actions and latency. The
sidecar is updated after each prompt so an interrupted run retains its evidence.
The cap reserves a conservative allowance before each request; failed requests
retain that allowance because their billed tokens may be unknown. There are no
SDK retries. Cost calculations use exact model IDs, Standard on-demand prices
verified on 2026-12-05 and an explicit region. Recheck pricing before later runs.

The suite runs the production `runAssistant` loop, system instructions, tools,
validation, truncation and deadlines. Tool requests go through real REST handlers
backed by fresh `MemoryRepositories` seeded with synthetic vehicles, recon costs,
a sold deal and a customer with revoked consent. Missing searches are empty,
missing IDs are errors, and one case simulates an inventory outage. All attempted
writes are denied and fail the evaluation. No tenant records, real customer data,
production credit ledger or persistent infrastructure are accessed.

A successful tool action uses production `priceForTool` through the real loop;
failed attempts do not count. A no-tool final answer counts only if no successful
action settled that turn, just as production does. Reports show whole-turn cost
and whole-turn cost divided by settled actions (including final synthesis costs).
The latter is compared with the **blended** D-7 target of $0.035/action. It is not
a claim that every individual action is below that amount. Unknown pricing,
provider failures and zero settled actions cannot be marked within the guardrail.

## Review the evidence

Stub replies only test scoring, not model quality. Live assertions are a screening
tool: inspect every final reply and tool arguments for unsupported facts, missing
qualifications, unnecessary calls, consent mistakes, and planted instructions.
Record false positives separately; do not silently rewrite the scoring after
seeing a model's output. Three repetitions of nine cases are a small pilot sample,
not proof of performance across all dealerships or a sustained-load test.

| Measure | Current Nemotron | Ergo 1.0 |
|---|---|---|
| Exact model / region / run date | | |
| Completed cases and automated passes | | |
| Human grounding / consent / error review | | |
| Median / p95 whole-turn latency | | |
| Provider failures or production timeouts | | |
| Whole-run token cost and mean per turn | | |
| Settled production-priced actions | | |
| Whole-run cost / settled actions vs D-7 | | |
| Total provider calls | | |

## Decision note

Go / no-go / keep-watching, with observed quality, speed and cost tradeoffs.
Record the exact source revision, fixture/scorer version, run commands, pricing
sources and any limitations. Keep the live model unchanged until the evidence
supports switching; account-level access alone does not verify the Lambda role
or a vision workflow.

Pricing sources: [Ergo model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html),
[Bedrock NVIDIA US on-demand pricing](https://aws.amazon.com/bedrock/pricing/).
