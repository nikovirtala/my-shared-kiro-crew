# 1.2 Copy kiro-remote's pipeline, without a rollback trigger

## Goal
`pipeline/` holds a trimmed copy of kiro-remote's pipeline stack, its policy simulation and its smoke checks; `deploy.toml` names them, with the settings, the preflights and an empty `rollback_triggers`; `docs/setup.md` lists the steps only a person can do.

## Notes
Implements MSC-6, MSC-7, MSC-8, MSC-9, MSC-10, MSC-11, MSC-13, MSC-17, MSC-18 and MSC-20, and EX-2 (docs/design/my-shared-crew.md: "The pipeline", "Smoke checks", "Steps only a person can do"). Copies from nikovirtala/kiro-remote: `packages/pipeline`, `scripts/pipeline.sh`, `deploy.toml` and `docs/pipeline.md`, trimmed to one stack.
- The image check (MSC-20) is a preflight of its own: arm64, `TpmSupport` `v2.0`, `BootMode` `uefi`, read with `ec2:DescribeImages` as the deploy role.

## Done when
- Unit tests, one per requirement listed in Notes and named with its id, pass in CI, including the preflight refusing a secret with no `AWSCURRENT` version (EX-2) and an image without NitroTPM.
- The pipeline app synthesizes, its stack test checks the roles and an empty `rollback_triggers`, and `deploy.toml` and the pipeline's names agree (a test fails when they differ).
- `docs/setup.md` lists every step only a person can do, in order, each with what they should see.
