# ADR-0001 Keep skill changes under human review

- **Status** accepted
- **Date** 2026-12-04

## Decision

Keep observed skill loading separate from estimated applicability, and present suggested edits for human review because the evidence is partial and skill files can direct future agent actions.

## Why

An extension can see a skill being loaded through Pi's command and read paths. Deciding where the skill could have helped depends on the request and the skills available at the time. The review model is asked to judge applicability from those inputs, and the extension adds observed use locally. Withholding the structured use flags reduces the chance that the reviewer treats a load as evidence of applicability. The review still includes a short activity excerpt to find repeated problems and reusable workflows.

A wrong trigger description can steer later sessions toward irrelevant instructions. A wrong draft can introduce instructions to run commands or change files. Human review gives the user a chance to check the cited requests and the proposed text before making it available to Pi. A separate tool-free model request keeps review text outside the working conversation.

## Looks like a bug when

The usage totals can include a request for which the assessment is unavailable. A report can contain a draft skill or a replacement trigger description that takes effect after the user applies it.
