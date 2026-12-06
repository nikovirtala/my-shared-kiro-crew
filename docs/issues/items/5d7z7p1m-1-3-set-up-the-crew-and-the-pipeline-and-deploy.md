# 1.3 Set up the crew and the pipeline, and deploy

## Goal
A person runs the steps in `docs/setup.md`: creates the crew and its Crew API key, puts the key in the secret, checks MCP tools are On, adds themselves, runs the image script and merges the AMI id, deploys the pipeline, completes the GitHub connection, confirms the alarm email, copies the settings, merges to `main`, and runs the freeze drill.

## Notes
Closes Gate 1, and the construct's Gate 1 with it. Every step is in `docs/setup.md` with what you should see; the pull request that sets the AMI constant is the only code change.

## Done when
- The pipeline's run for the merge deploys `MySharedKiroCrew` and its smoke checks pass: one instance in service, instance status PASS or INFO, Connected PASS.
- `aws ssm get-parameter` on the bootstrap-status parameter reads `connected: 0.14.2 <time>`, and the Kiro console shows the crew **Healthy** and **Connected**.
- The freeze drill: the run rolls back, freezes and notifies, and `deploy unfreeze` after the revert clears it.
