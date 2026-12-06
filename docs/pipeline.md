# The deploy pipeline

Every merge to `main` deploys `MySharedKiroCrew`, runs the smoke checks, runs the pending one-off deployment tasks (there are none yet), and on a failure rolls back to the last good commit and freezes itself. A person deploys by hand only through the break-glass path below. This page is reference: what the pipeline does and what each part may do. The steps to set it up once are in [setup.md](setup.md).

**This pipeline is a copy.** It is the second copy of [kiro-remote's pipeline](https://github.com/nikovirtala/kiro-remote/blob/main/docs/pipeline.md), taken at kiro-remote commit `1c6f9bc` and trimmed to this repository. The two can drift until [ark](https://github.com/nikovirtala/ark) offers the pipeline as a package; extracting it then should be a diff, so the differences are few and listed under [Differences from kiro-remote](#differences-from-kiro-remote). The run is [`@nikovirtala/deployment`](https://github.com/nikovirtala/ark/tree/main/packages/deployment) 0.1.0 ([its design](https://github.com/nikovirtala/ark/blob/main/docs/04-deployment-v1.md)).

The parts: `deploy.toml` (every name the run uses, the settings and the preflights), `pipeline/` (the pipeline stack, its own CDK app; the smoke checks; the preflights; the policy simulation), `tasks/` (the deployment tasks), `scripts/pipeline.sh` (the commands).

## What happens on a merge

```text
GitHub (push to main) → CodeConnections → CodePipeline V2 (SUPERSEDED) → one stage, one CodeBuild action
```

| #   | Step | As | If it fails |
| --- | --- | --- | --- |
| 1 | The pipeline starts on a push to `main`. One run at a time, and a run waiting behind another is replaced by a newer one (SUPERSEDED) | CodePipeline | |
| 2 | **Freeze flag.** If `/my-shared-kiro-crew/deployment/frozen` exists, or cannot be read, the run stops at once and says `PIPELINE FROZEN`, before anything is installed | the runner | the run fails, nothing is deployed |
| 3 | **Check.** Node, pnpm and ShellCheck from `mise.toml`, `pnpm install --frozen-lockfile`, `pnpm check`: the project's build with its tests, without the steps that write files (the `check` task in `.projenrc.ts`) | the runner | nothing is deployed, nothing is frozen |
| 4 | **Settings and preflights.** The settings from SSM against the schema in `deploy.toml`, then three preflights: the secret named by `CREW_API_KEY_SECRET_ARN` exists, it has a version marked `AWSCURRENT`, and the image in `src/main.ts` is `available`, `arm64`, `TpmSupport` `v2.0` and `BootMode` `uefi` | the deploy role | refused: nothing deployed, nothing frozen, the topic is told |
| 5 | **Synth** of the stack with the settings and the provenance (the commit, the repository, the environment) | the deploy role | refused, as above |
| 6 | **Deploy** `MySharedKiroCrew` (`cdk deploy`). No rollback trigger. The group's update completes only on the new instance's success signal, which the bootstrap sends once the relay lease is connected | the deploy role | freeze, roll back, notify |
| 7 | **Smoke.** `node pipeline/scripts/smoke.ts --json`: one instance in service, instance status, and a `Connected` datapoint of 1 within 5 minutes | the smoke role | freeze, roll back, notify |
| 8 | **Deployment tasks.** Every file in `tasks/` whose id is not in the ledger, in order, each with a dry run first, each as the role it declares | the task roles | freeze, notify, **no rollback** |
| 9 | **Success.** The commit becomes the last good one | the runner | |

On a failed deploy or smoke check the run sets the freeze flag **first**, then deploys the last good commit from a `git worktree` of it with the same settings, then publishes what failed to the topic `my-shared-kiro-crew-deployment`. Each run that gets past the flag is also a [GitHub deployment](https://github.com/nikovirtala/my-shared-kiro-crew/deployments) of its commit to `production`: in progress, then success, failure (a failed deploy, smoke check or task) or error (refused); a success marks the earlier ones inactive.

A refused run (a preflight, a setting, a failed check) deploys nothing and freezes nothing. After you fix the cause, the next merge, or **Release change** on `my-shared-kiro-crew-deploy`, runs again.

## The settings: `deploy.env` into SSM

```sh
./scripts/pipeline.sh settings
```

It copies the settings of `deploy.env` that `deploy.toml` lists into `/my-shared-kiro-crew/deployment/settings/` and removes parameters the file no longer sets. It refuses, and writes nothing, when the REQUIRED one is missing or malformed. `deploy.env` is gitignored, and `deploy.env.example` shows its keys.

| Setting | Context key | Required | Effect when missing |
| --- | --- | --- | --- |
| `CREW_API_KEY_SECRET_ARN` | `crewApiKeySecretArn` | Yes | The deploy is refused: without the Crew API key the crew cannot connect. It must be the full ARN of `my-shared-kiro-crew/crew-api-key` in `eu-west-1`, with its six-character suffix |
| `ALARM_EMAIL` | `alarmEmail` | No | The crew stack's alarm topic has no subscriber |

`AWS_PROFILE` and `AWS_ACCOUNT_ID` in `deploy.env` are `pipeline.sh`'s own and are not copied. SSM cannot hold a blank value, so leave an optional setting out of the file to turn it off. Secrets are never settings: a setting names a secret, and the pipeline never reads its value.

## Smoke checks

`pipeline/src/smoke/checks.ts`, run as the smoke role. The group's name comes from the stack's output `CrewGroupName<hash>`, and the metric's dimension is the construct's id, `Crew` (`CREW_CONSTRUCT_ID` in `src/main.ts`).

| Check | PASS | INFO | FAIL |
| --- | --- | --- | --- |
| The stack is deployed and has its outputs | `CREATE_COMPLETE` or `UPDATE_COMPLETE`, with the group's name | | Anything else |
| One instance in service | Exactly one `InService`, `Healthy` instance | | Two or more at once, or none after 5 minutes of reading every 30 seconds |
| Instance status | System and instance status `ok` | `initializing` or `insufficient-data`, and no instance in service to read | Either is `impaired`, or a status the check does not know |
| Connected | The newest `KiroCrewHost` `Connected` datapoint (dimension `ConstructId` = `Crew`, minimum over 60 seconds) is 1 | | Still 0, or still no datapoint, 5 minutes after the first read |

The checks poll where an upgrade's replacement (the old instance gone, the new one installing) has to be told from a broken crew: an instance still installing is not a failure until the 5 minutes have passed. The Connected check reads from two minutes before it started, so the previous instance's last datapoints cannot pass for the new one; a 0 that turns into a 1 within the 5 minutes passes. The group check waits for an instance as long as the Connected check waits for the metric.

```sh
node pipeline/scripts/smoke.ts --dry-run    # every check's calls, none made
node pipeline/scripts/smoke.ts              # the checks, with your read-only credentials (up to 5 minutes)
```

## Freeze and unfreeze

```sh
./scripts/pipeline.sh status                  # frozen or not, the last good commit, the last runs, the tasks
./scripts/pipeline.sh freeze "why"            # stop merges from deploying
./scripts/pipeline.sh unfreeze                # clear it, after you fixed what froze it
./scripts/pipeline.sh dry-run                 # what a run would do now: the flag, the settings, the pending tasks
```

A frozen run fails at once and does not notify again. The alarm `my-shared-kiro-crew-deploy-pipeline-build-failed` publishes to the same topic when a build fails without having told you (an install that failed, an expired connection). `status`, `tasks`, `dry-run` and `simulate` only read; an agent may run them. `settings`, `bootstrap`, `unfreeze`, `run` and `forget` are for people, and refuse when `ARK_AGENT` is set.

## Deployment tasks

There is none yet. `tasks/README.md` says how to write one, and the role mechanism is in place (`pipeline/src/task-roles.ts`, empty). By hand:

```sh
./scripts/pipeline.sh tasks                     # pending or done
./scripts/pipeline.sh dry-run <id>              # one task's dry run, with your credentials
./scripts/pipeline.sh run <id>                  # dry run first, then the run, recorded in the ledger
./scripts/pipeline.sh forget <id>               # back to pending (after a destroy and redeploy of the crew)
```

## Deploy by hand when the pipeline is broken

Break-glass is a `cdk deploy` of the crew's stack with the settings by hand, after freezing, so that a merge does not deploy over you:

```sh
./scripts/pipeline.sh freeze "deploying by hand"
AWS_PROFILE=<profile> pnpm exec cdk deploy MySharedKiroCrew --require-approval never \
  -c crewApiKeySecretArn=<the secret's full ARN> [-c alarmEmail=<address>]
./scripts/pipeline.sh unfreeze
```

The stack needs the same two settings the pipeline gives it (the context keys in `SETTINGS`, `src/main.ts`). A deploy by hand does not move the last good commit, so a rollback after it goes to the previous pipeline-approved commit, it runs no preflight and no smoke check, and it stamps no provenance: run `node pipeline/scripts/smoke.ts` with read-only credentials afterwards, and check the crew's **Health** panel.

If the pipeline itself is the problem (a bad build spec, a lost connection), fix it and run `./scripts/pipeline.sh bootstrap` again: a plain `cdk deploy` of the pipeline stack, safe to repeat. The ledger table, the log group and the freeze flag survive it.

## Why there is no rollback trigger

`rollback_triggers` in `deploy.toml` is empty ([ADR g3dkgf04](adr/decisions/g3dkgf04-copy-kiro-remotes-deployment-pipeline-without-a-rollback.md), which replaced the first decision to copy the pipeline with the `Connected` alarm as a trigger). kiro-remote's pipeline passes its alarms to CloudFormation as rollback triggers. CloudFormation watches a trigger's alarms during the stack operation as well as afterwards, and the construct's `Connected` alarm treats missing data as breaching: it goes into alarm while the old instance is gone and the new one installs, so every upgrade would roll back. The first deploy would fail too, because a trigger names an alarm that does not exist yet.

The proof that a deployment left the crew connected comes from two other places: the group's update, which completes only on the new instance's success signal (sent once the relay lease is connected), and then the smoke check, which needs a `Connected` datapoint of 1. A crew that disconnects after the smoke check has passed is reported by the construct's alarms to the crew stack's alarm topic, and is not rolled back. Those alarms fire and recover during every upgrade, so the topic shows an alarm and its recovery for each one.

## The roles

| Role | Trusts | May |
| --- | --- | --- |
| `my-shared-kiro-crew-deployment-runner` (the build) | the CodeBuild service | read the settings and the freeze flag, set the flag (not delete it), read and write the ledger (not delete), publish to the topic, read the GitHub token, `sts:AssumeRole` the work roles. No CloudFormation, Auto Scaling, EC2, Lambda, S3, KMS or other secret |
| `my-shared-kiro-crew-deployment-deploy` | the runner | assume the four CDK bootstrap roles of `eu-west-1`, `secretsmanager:DescribeSecret` on the name `my-shared-kiro-crew/crew-api-key` only (the versions, never the value), and `ec2:DescribeImages` (it has no resource-level permission). No `DescribeStacks`: there is no stack preflight, because the first run creates the stack |
| `my-shared-kiro-crew-deployment-smoke` | the runner | `cloudformation:DescribeStacks` on the stack, `autoscaling:DescribeAutoScalingGroups`, `ec2:DescribeInstanceStatus` and `cloudwatch:GetMetricStatistics`. Nothing on the instance: no Session Manager, no Run Command, no secret value, no log event |
| `my-shared-kiro-crew-deployment-task-<name>` | the runner | one task's names (`pipeline/src/task-roles.ts`). None yet |

`./scripts/pipeline.sh simulate` evaluates every role with IAM's own engine (`iam simulate-custom-policy`, read-only) on the synthesized template, with a refusal beside every grant. It shows the smoke role refused `ssm:StartSession` and `ssm:SendCommand` on the instance, `secretsmanager:GetSecretValue` on the Crew API key's secret, and `logs:GetLogEvents` and `logs:FilterLogEvents` on the construct's log group. The simulator does not evaluate trust policies, so trust is decided by `trustAllows` in the same script, for the two shapes the stack emits, and `--deployed` compares it with the deployed roles. It needs credentials that may call `iam:SimulateCustomPolicy` (and `iam:SimulatePrincipalPolicy` and `iam:GetRole` with `--deployed`). The same cases run in `pipeline/test/simulate-policy.test.ts` against the policy documents, without credentials.

## What only the first run shows

The tests and the simulation cannot show these; the first run in the account, task 1.3, does:

- the build clones the history itself and checks out the pipeline's commit, so the rollback's `git worktree` finds the last good commit. The source action hands over a zip instead of CodeBuild's clone, because CodeBuild's own download cannot read this repository's SHA-256 objects (`pkt-line 3: no space after hash`); the image's git can;
- `mise.run` installs Node 26, pnpm and ShellCheck on the ARM image, and `pnpm check` passes there (the suites that need the AWS Emulator are skipped without it, with a warning);
- the CDK bootstrap roles accept the deploy role's session, and the runner can assume each work role;
- the preflights' calls run as the deploy role without a missing permission (`DescribeSecret` by name, `DescribeImages`);
- an `m9g.large` launches in `eu-west-1c` from the image, the group's update completes on the instance's success signal, and the instance's status checks reach `ok`;
- a `Connected` datapoint of 1 arrives within the 5 minutes, and the smoke role's reads work;
- the construct's alarms go to the crew stack's topic, and the crew shows **Healthy** and **Connected** in the Kiro console.

## Differences from kiro-remote

| Difference | Why |
| --- | --- |
| One service stack, `MySharedKiroCrew`; no DNS stack | The crew has no domain |
| `rollback_triggers = []`, and no `monitoringMinutes` in the pipeline's config or the build's environment | [Why there is no rollback trigger](#why-there-is-no-rollback-trigger) |
| No `stack` preflight; a `secret` preflight, a command preflight for the secret's `AWSCURRENT` version, and a command preflight for the image | The first run creates the stack; the built-in `secret` preflight only checks that the secret exists |
| The deploy role describes one secret by name and the images; the smoke role reads the group, instance status and metrics | What this repository's preflights and checks call |
| No Docker (`privileged` off) and the build installs ShellCheck with mise | This repository builds no image, and `mise.toml` pins ShellCheck for the shell scripts |
| The check step is `pnpm check`, a projen task, not the repository's `build` | `projen build` regenerates the project, installs Homebrew and writes files; the check must not |
| The Region, the stack's name and the settings' prefix come from `src/main.ts` and `pipeline/src/names.ts`, not from the shell script | One edit for a rename |
| `scripts/pipeline.sh` has no default account: `AWS_ACCOUNT_ID` is in `deploy.env`; and it accepts credentials already in the environment in place of a profile | The repository is public: no account id is committed |
| One projen project holds both CDK apps; `pipeline/` has its own `cdk.json` and `tsconfig.json`, and `projen build` type-checks and synthesizes it | A second package would need a second lockfile and toolchain for one app |
| The tests that need AWS run against the AWS Emulator in CI | `pipeline/test/emulator.test.ts` |

## Sources

- [Design: the pipeline, smoke checks, settings and secrets, the image](design/my-shared-crew.md) and its [plan](plan/my-shared-crew.md)
- [ADR g3dkgf04](adr/decisions/g3dkgf04-copy-kiro-remotes-deployment-pipeline-without-a-rollback.md): the pipeline without a rollback trigger; [ADR x5ty96pb](adr/decisions/x5ty96pb-run-the-crew-on-m9g-large-from-a-nitrotpm-enabled-image.md): the image
- [kiro-remote's pipeline runbook](https://github.com/nikovirtala/kiro-remote/blob/main/docs/pipeline.md), commit `1c6f9bc`
- [`@nikovirtala/deployment`](https://github.com/nikovirtala/ark/tree/main/packages/deployment) 0.1.0
- `deploy.toml`, `pipeline/src/names.ts`, `pipeline/src/pipeline-stack.ts`, `pipeline/src/smoke/checks.ts`, `pipeline/src/preflight/`, `pipeline/scripts/simulate-pipeline-policy.ts`, `scripts/pipeline.sh`, `tasks/README.md`
