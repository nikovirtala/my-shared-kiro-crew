# Take the crew's relay lease in us-east-1

## Context
A shared crew takes its relay lease in the Region of the Kiro profile where it was created, whatever Region its host runs in (design Q-1). The Kiro profile is in US East (N. Virginia).

## Decision
The stack passes `kiroRegion` `us-east-1` to the construct, as a constant in `src/main.ts`, and the crew is created in the Kiro console's `us-east-1` view.

## Scope
docs/design/my-shared-crew.md: account and Regions; `src/main.ts`.

## Consequences
The host in `eu-north-1` connects to `host.us-east-1.relay.kiro.dev` and `management.us-east-1.kiro.dev`. Moving the profile to another Region would mean a new crew and a new key.
