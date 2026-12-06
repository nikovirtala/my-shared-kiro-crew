# Phase 1: The crew runs, deployed by the pipeline

## Goal
Build the stack, the image script and the pipeline, and run the steps only a person can do, so a merge to `main` deploys a crew that the Kiro console shows connected.

## Notes
The first deploy here is also Gate 1 of the construct's plan (nikovirtala/cdk-shared-kiro-crew-host, `shared-crew-host`): its first deploy against a real Crew API key.

## Done when
- A merge to `main` deploys `MySharedKiroCrew` through the pipeline, and its smoke checks pass: one instance in service, instance status PASS or INFO, Connected PASS.
- The bootstrap-status parameter reads `connected: <version> <time>`, and the Kiro console shows the crew **Healthy** and **Connected**.
- The freeze drill rolls back, freezes and notifies, and `deploy unfreeze` clears it.
