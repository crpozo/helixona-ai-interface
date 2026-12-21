# Keeping the models current

The model picker offers one entry per line of each vendor, and each entry always points to the newest
model of its line:

| Vendor | Lines (alias) |
|---|---|
| Claude (Anthropic API) | Haiku (`haiku`), Sonnet (`sonnet`), Opus (`opus`), Fable (`fable`) |
| OpenAI (OpenAI API) | Luna (`gpt-luna`), Terra (`gpt-terra`), Sol (`gpt-sol`), Astra (`gpt-astra`) |

A new version replaces the old one under the same alias, so the picker never grows with versions:
conversations, per-person model permissions and the default follow the alias. The picker itself shows one
tab per vendor and a list that scrolls past six rows, so a new line or vendor does not change its size.

A scheduled task checks for new versions and applies this runbook. It can also be run by hand.

## Runbook

1. **Find what is current.** Claude: the models overview at
   `https://platform.claude.com/docs/en/about-claude/models/overview` and the migration guide of any new
   model. OpenAI: `https://developers.openai.com/api/docs/models` and
   `https://developers.openai.com/api/docs/pricing`. Use only ids and prices read from those pages.
2. **Compare with `packages/core/src/catalog.ts`** (`DEFAULT_CATALOG`, `OPENAI_MODELS`). Nothing newer in
   any of the eight lines: stop, change nothing.
3. **Update only when all of this holds** for the new model:
   - it is the direct successor in one of the eight lines (same family name, higher version), generally
     available on the vendor's own API, not a preview;
   - its list price is not higher than the model it replaces;
   - its data-retention and agreement requirements are ones the clinic already meets (30-day retention
     with HIPAA readiness at Anthropic; the BAA with OpenAI), and the vendor does not exclude it from HIPAA
     or BAA coverage;
   - the request the app already sends is accepted as is (adaptive thinking, explicit effort, no forced
     tool choice, no sampling parameters; the Responses API with `store: false` for OpenAI), so the
     change is the catalog plus tests and documents.
   If any point fails, or the vendor adds a new line, renames a line or retires one: change nothing and
   report what was found and what decision is needed.
4. **Make the change** the way the earlier ones were made (see the commits "Opus and Sonnet aliases move
   to…" and "OpenAI aliases move to…"):
   - Claude: the alias gets the new id, label and prices; the model it replaces becomes its first refusal
     and availability fallback and moves to `fallbackModels`; other aliases that fell back to the old
     model point to the new one; add the id to `CATALOG_MODEL_IDS` in `packages/infra/lib/config.ts`.
   - OpenAI: the alias gets the new id, label and prices; the model it replaces goes to
     `OPENAI_PREVIOUS_MODELS` so past answers keep their name and price.
   - Update tests, demo data, `docs/HIPAA.md`, and the risk analysis source
     (`tools/hipaa-docs/content/risk.js`: model list, a new version row and date), then rebuild it with
     `cd tools/hipaa-docs && npm ci && npm run build` and restore the two Word files that did not change
     (Policies, Training).
5. **Verify**: `npm run verify` must pass in full.
6. **Ship**: commit on `claude/bedrock-hipaa-interface-8ywmm6`, push, check that no `deploy.yml` run is in
   progress, dispatch `deploy.yml` with `stage=prod` and an empty `image_tag`, and wait for it to succeed.
   A failed deploy is fixed or reverted; production is never left on a failing run.
7. **Report** in a few lines: which lines moved, from and to which model, price changes, and anything
   skipped and why. New models are not tested against the live APIs from here, so the report asks for one
   test message on each new model.
