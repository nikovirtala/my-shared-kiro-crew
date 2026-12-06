# Pin the instance's image as a constant

## Context
The construct's cached image lookup writes the account id into `cdk.context.json`, and without a cached value every pipeline synth would resolve the latest image and replace the instance without a reviewed diff.

## Decision
The AMI id is a constant in `src/main.ts`, passed as the construct's `machineImageId`, and changed by pull request.

## Scope
docs/design/my-shared-crew.md: the image; `src/main.ts`.

## Consequences
Image updates are deliberate and reviewed, and each replaces the instance. Nobody bumps the image automatically, so it ages until a pull request bumps it.
