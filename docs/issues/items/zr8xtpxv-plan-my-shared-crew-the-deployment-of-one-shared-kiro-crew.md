# Plan: my-shared-crew — The deployment of one shared Kiro Crew

## Goal
Deploy one shared Kiro Crew to `eu-west-1` with cdk-shared-kiro-crew-host, through a pipeline that deploys every merge to `main`, proves the crew connected, and rolls back and freezes itself on a failure.

## Notes
[design doc](docs/design/my-shared-crew.md), [plan](docs/plan/my-shared-crew.md). The design has no open question: Q-1 and Q-3 are decided, Q-2 and Q-4 withdrawn.

## Done when
Every gate is met.
