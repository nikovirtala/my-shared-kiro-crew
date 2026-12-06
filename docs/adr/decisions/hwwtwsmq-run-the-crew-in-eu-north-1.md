# Run the crew in eu-north-1

## Context
The host Region does not have to match the Kiro profile's. Options weighed: beside the relay in the profile's Region, or beside the owner's other infrastructure.

## Decision
The crew's host and its pipeline run in Europe (Stockholm), `eu-north-1`.

## Scope
docs/design/my-shared-crew.md: account and Regions; `src/main.ts` and `deploy.toml`.

## Consequences
The host is close to the owner. Its traffic to the relay and to the model crosses to `us-east-1` either way, over HTTPS.
