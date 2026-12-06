# Run the crew in eu-west-1

## Context
The crew is to run on M9g, the Graviton5 general purpose instances, which are not offered in Europe (Stockholm), `eu-north-1`, where ADR `hwwtwsmq` put it. AWS announced M9g in US East, US West and Europe (Frankfurt) in June 2026, in Europe (Ireland) and three Asia Pacific Regions in September, and in Asia Pacific (Malaysia) and Europe (Spain) in October. The host Region still does not have to match the Kiro profile's: the crew's traffic to the relay and the model goes to `us-east-1` either way. Options weighed: stay in `eu-north-1` on an older generation, Frankfurt, or Ireland.

## Decision
The crew's host and its pipeline run in Europe (Ireland), `eu-west-1`, in an Availability Zone that offers `m9g.large`, named by a constant.

## Scope
docs/design/my-shared-crew.md: account and Regions, network; `src/main.ts` and `deploy.toml`.

## Consequences
The crew sits beside the owner's other workloads in Ireland, such as longplay, in an account and Region that are already CDK-bootstrapped, and beside the Identity Center instance in `eu-west-1`. Not every Availability Zone offers a new instance type at first, so the zone constant is checked against the instance type's offerings before the first deploy; moving the zone later is a restore from a snapshot.
