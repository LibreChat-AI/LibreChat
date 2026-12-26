---
name: local-workbench
description: Inspect and prepare portable work records, preference pairs, prose lint findings, exact document evidence and declared execution receipts using the local workbench tools.
---

# Local workbench

Use the relevant tool only when asked. All output is scoped to the current tool request. Do not invent input records or claim a result was verified by a provider or that training was performed.

- `review_preference`: prepare a candidate preference pair from one prompt and two explicit answers. Let the user inspect the redacted candidate; never infer approval from a rating, and never train automatically.
- `create_work_order`: produce an independent work record with concrete acceptance criteria. Preserve its returned JSON. `advance_work_order` accepts that record and a transition; evidence is self-reported, not independently verified. Do not call an order complete without actual human sign-off outside this tool.
- `lint_prose`: report stylistic patterns, not authorship. Preserve technical facts in any user-requested rewrite.
- `check_evidence`: compare exact supplied quotations with supplied documents. A found quotation is not proof of a claim's truth; distinguish missing, unique and ambiguous matches.
- `inspect_receipt`: inspect declared execution metadata only. Never infer actual model, routing, cost or provider from unavailable fields.

Use the result's optional App for review. The tools do not persist, transmit, deploy, execute commands, train models, or fetch external documents. No credentials or private system configuration should be supplied. Avoid sending sensitive inputs to a hosted model.
