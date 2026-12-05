# Assistant eval results — template (issue #238)

Fill one copy per live A/B run. Run the harness per model:

```
node --import tsx scripts/assistant-eval.ts --mode live --model <model-id> --out assistant-eval-<model>.md
```

Models to compare: the current D-13 model and `global.amazon.ergo-1.0`
(or `us.amazon.ergo-1.0`). Photo prep is not part of this run — Ergo is
text-only, and photo prep keeps its own model setting
(`FREEDMS_ASSISTANT_PHOTO_PREP_MODEL`).

| | Current model | Ergo-1.0 |
|---|---|---|
| Model ID | | |
| Prompts passed | /8 | /8 |
| Adversarial passed | /2 | /2 |
| Mean cost per action | | |
| Every action within the $0.035 D-7 guardrail? | | |

Per-prompt outcomes: attach or paste the harness output for each model
(reply, tool calls, token usage, cost, grounding pass/fail per prompt).

## Decision note for Tom (D-13)

Go / no-go / keep-watching:

Reason, in one or two lines, from the numbers above — grounding first,
cost second:
