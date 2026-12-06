# Phase 1: The crew runs, deployed by the pipeline

## Goal
Build the stack, the image script and the pipeline, and run the steps only a person can do, so a merge to `main` deploys a crew that the Kiro console shows connected.

## Notes
The first deploy here is also Gate 1 of the construct's plan (nikovirtala/cdk-shared-kiro-crew-host, `shared-crew-host`): its first deploy against a real Crew API key.

The design's questions are settled: Q-1 (the Kiro profile in `us-east-1`, ADR `j4zx1fcc`) and Q-3 (the cloudgardener-dev account, ADR `0nz8gd9j`) are decided and carried out by task 1.1; Q-2 and Q-4 are withdrawn.

## Done when
- A merge to `main` deploys `MySharedKiroCrew` through the pipeline, and its smoke checks pass: one instance in service, instance status PASS or INFO, Connected PASS.
- The bootstrap-status parameter reads `connected: <version> <time>`, and the Kiro console shows the crew **Healthy** and **Connected**.
- The freeze drill rolls back, freezes and notifies, and `deploy unfreeze` clears it.
