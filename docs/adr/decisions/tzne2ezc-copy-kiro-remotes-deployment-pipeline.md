# Copy kiro-remote's deployment pipeline

## Context
kiro-remote deploys with a pipeline built on `@nikovirtala/deployment`: a freeze flag, checks, deploy with rollback, smoke checks, deployment tasks. ark does not yet offer the pipeline stack itself as a package. Options weighed: copy kiro-remote's pipeline, extract it into ark first, or GitHub Actions with OIDC.

## Decision
This repository copies kiro-remote's pipeline stack and scripts into `pipeline/`, trimmed to one stack, with the construct's `Connected` alarm as a rollback trigger.

## Scope
docs/design/my-shared-crew.md: the pipeline; `pipeline/`, `deploy.toml` and `scripts/`.

## Consequences
The crew gets the same deploy guarantees as kiro-remote now. The two copies can drift until a pipeline package exists in ark; that extraction is its own design.
