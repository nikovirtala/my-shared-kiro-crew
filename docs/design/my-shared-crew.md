# Design document: Deployment of a personal shared Kiro Crew

## Context and scope

This repository deploys one [shared Kiro Crew](https://kiro.dev/docs/crew/shared-crews/) into an AWS account, with the [`cdk-shared-kiro-crew-host`](https://github.com/nikovirtala/cdk-shared-kiro-crew-host) construct. The construct's [design](https://github.com/nikovirtala/cdk-shared-kiro-crew-host/blob/main/docs/design/shared-crew-host.md) covers the host itself: an Auto Scaling group of one instance, a pinned Kiro Crew release, the crew's state on its own volume, the Crew API key from Secrets Manager, and a `Connected` metric with an alarm. This design covers what is particular to this deployment: which account and Regions, which network, where the key lives, how a change reaches the account, and what proves a deployment worked.

What exists today:

- An AWS IAM Identity Center instance in Europe (Ireland) (`eu-west-1`), with its access portal at `https://nikovirtala.awsapps.com/start`.
- A Kiro credit pool in the account, with a seat for the user `nikovirtala` (`niko.virtala@hey.com`). Shared crews require IAM Identity Center and a credit pool, and each crew holds its own seat from the pool.
- [kiro-remote](https://github.com/nikovirtala/kiro-remote), deployed to Europe (Stockholm) (`eu-north-1`) by a pipeline built on [`@nikovirtala/deployment`](https://github.com/nikovirtala/ark/tree/main/packages/deployment): CodePipeline V2 with one CodeBuild action that checks a freeze flag, deploys, runs smoke checks and one-off deployment tasks, and rolls back and freezes itself on a failure. Its [runbook](https://github.com/nikovirtala/kiro-remote/blob/main/docs/pipeline.md) is the prior art for this repository's pipeline.

### Sources

- [Shared Kiro Crew](https://kiro.dev/docs/crew/shared-crews/) and the [0.14 changelog](https://kiro.dev/changelog/crew/0-14/)
- [Kiro supported regions](https://kiro.dev/docs/enterprise/supported-regions/): in the commercial Regions, Kiro profiles live in US East (N. Virginia) or Europe (Frankfurt), and may be in a different Region from IAM Identity Center
- [ark's deployment design](https://github.com/nikovirtala/ark/blob/main/docs/04-deployment-v1.md), the [deployment package's README](https://github.com/nikovirtala/ark/tree/main/packages/deployment) and kiro-remote's [pipeline runbook](https://github.com/nikovirtala/kiro-remote/blob/main/docs/pipeline.md)
- M9g's Regions: [general availability](https://aws.amazon.com/about-aws/whats-new/2026/06/ec2-m9g-m9gd-instances-graviton5-processors-available/) (US East, US West, Frankfurt), [Ireland and Asia Pacific](https://aws.amazon.com/about-aws/whats-new/2026/09/ec2-m9g-m9gd-four-regions/), [Malaysia and Spain](https://aws.amazon.com/about-aws/whats-new/2026/10/ec2-c9g-m9g-instances-additional-regions/), and its [sizes](https://aws.amazon.com/blogs/aws/now-available-amazon-ec2-m9g-and-m9gd-instances-powered-by-new-aws-graviton5-processors/)
- NitroTPM: [requirements and instance types](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/enable-nitrotpm-prerequisites.html), [enabling a Linux AMI](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/enable-nitrotpm-support-on-ami.html), and Amazon Linux 2023's [UEFI Secure Boot](https://docs.aws.amazon.com/linux/al2023/ug/uefi-secure-boot.html) page, which says its AMIs don't support NitroTPM

## Why a design doc

The construct leaves several choices to its user, and each is easy to get wrong once and expensive to change later: the network (a NAT gateway is billed every hour; a public IP widens the surface), how the instance's image stays stable without committing the account id, where the host runs relative to the Kiro profile (the relay lease Region must match the profile, not the host), and how a deployment is proven when the console's health view has no API. It also has to decide how much of kiro-remote's pipeline to copy before ark offers it as a package.

## Goals and non-goals

### Goals

- A merge to `main` deploys the crew; no person runs `cdk deploy` except to set up the pipeline once.
- Upgrading Kiro Crew, or the instance's image, is a pull request that changes one constant.
- A deployment that leaves the crew disconnected fails, rolls back and freezes the pipeline.
- The repository stays public: no account id, key or setting value is committed, `cdk.context.json` included.
- The steps only a person can do are written down once, in this repository.

### Non-goals

- **Several environments.** One crew, one account, production only; a test crew would hold a second seat from the pool.
- **Teammates beyond the owner at first.** Others are added on the crew's Users tab later; nothing here changes for them.
- **Automatic Kiro Crew upgrades.** A bot could open the version bump when a release appears; bumps start by hand, until a few have gone through.
- **Reusing kiro-remote's pipeline as a package.** Extracting a pipeline construct into ark is its own design; this repository copies what it needs and says so.

## Overview

The crew runs in `eu-west-1` in the cloudgardener-dev account, on an `m9g.large` instance, in a VPC the stack creates: one public subnet in one Availability Zone, an internet gateway, no NAT gateway. The instance has a public IP and the construct's security group has no inbound rules; Session Manager and the relay are both outbound connections. Creating the VPC rather than looking up the default one keeps the account id out of `cdk.context.json`, and the instance's image is an AMI id constant for the same reason: our own copy of Amazon Linux 2023, registered with NitroTPM support. Its relay lease is taken in `us-east-1`, where the Kiro profile is.

`src/main.ts` holds the one stack, `MySharedKiroCrew`, with the construct, the Kiro Crew version and the AMI id as constants, so an upgrade is a reviewed diff. The Crew API key lives in a Secrets Manager secret created by hand; the stack reads its ARN from a deployment setting, never its value. A pipeline stack, its own CDK app under `pipeline/` deployed once by hand, runs `@nikovirtala/deployment` on every merge: freeze flag, `pnpm check`, preflight, synth, deploy, smoke checks, deployment tasks.

The weakest part is "connected" itself. The construct publishes its `Connected` metric from the gateway's tunnel status endpoint, an internal API of Kiro Crew that a release can change; until a few upgrades have gone through, the console, by eye, is the only independent proof.

## Detailed design

### Account and Regions

| Choice | Value | Why |
| --- | --- | --- |
| Account | cloudgardener-dev (ADR `0nz8gd9j`) | Its id is named only in `deploy.env` and the pipeline, never in the repository |
| Host Region | `eu-west-1` (ADR `301zt71h`, superseding `hwwtwsmq`) | Offers M9g, which `eu-north-1` does not; beside the owner's other workloads and the Identity Center instance, and already CDK-bootstrapped. It does not have to match Kiro's |
| Kiro profile Region | `us-east-1` (ADR `j4zx1fcc`) | The relay lease must be taken where the crew was created: `host.us-east-1.relay.kiro.dev` and `management.us-east-1.kiro.dev` |
| Identity Center | `eu-west-1`, unchanged | Kiro supports an Identity Center in a different Region from the profile |

### Network

The stack creates a VPC with one public subnet in `eu-west-1c` and an internet gateway, and passes it to the construct with `associatePublicIpAddress: true`. The Availability Zone is a constant, because the crew's data volume lives in it and moving it is a restore from a snapshot. It must offer `m9g.large`, which `aws ec2 describe-instance-type-offerings --location-type availability-zone` shows, because a new instance type does not reach every zone at once; zone names map to physical zones per account, so the check is made in the deployment's own account. Nothing listens on the public IP; the residual risk is a mistake in the security group, which MSC-12 guards with a template test.

The instance needs outbound HTTPS to non-AWS hosts (the Kiro relay, the Kiro Crew CDN, the installer's Python and package sources), so VPC endpoints alone cannot replace internet egress. Every alternative that hides the instance's address adds an hourly cost: a NAT gateway is billed by the hour and per gigabyte, and a NAT instance is a second instance to patch. A public IPv4 address is billed by the hour too, at a fraction of a NAT gateway. IPv6 with an egress-only internet gateway would avoid both, but we have found nothing saying the relay or the CDN answer over IPv6.

### The instance

The stack passes `instanceType: m9g.large` (2 vCPU, 8 GiB, Graviton5) instead of the construct's `m7g.xlarge` default (ADR `x5ty96pb`). The crew's coding work runs in Kiro cloud sessions through kiro-remote, so the host runs only the gateway, the relay lease, schedules, memory and the crew's own chat turns, whose model runs remotely. Its largest resident pieces are the memory-search model (about 610 MB), the Python gateway and a kiro-cli or engine process per running chat. M9g supports NitroTPM, and so must any type the crew moves to later.

### The image

The image must be registered for NitroTPM: `TpmSupport` `v2.0` and `BootMode` `uefi`. Amazon Linux AMIs are not, and the setting cannot be added to an image after it is registered, so the image is our own. A script a person runs, `scripts/tpm-image.sh <source AMI id>`, copies an Amazon Linux 2023 arm64 AMI into the account with `aws ec2 copy-image`, registers the copy's root snapshot as a new image with `aws ec2 register-image --tpm-support v2.0 --boot-mode uefi --architecture arm64`, deregisters the intermediate copy, and prints the new id. The preflight refuses a deploy whose image is not `arm64`, `v2.0` and `uefi`, read with `ec2:DescribeImages`. The TPM's state is not in EBS snapshots, so nothing on the data volume is sealed to it.

The AMI id is a constant in `src/main.ts`, passed as the construct's `machineImageId`. The construct's cached lookup would write the account id into `cdk.context.json`; without a cached value, every pipeline synth would resolve the latest image, and a new image would replace the instance with no reviewed diff. A pull request bumps the constant, like the Kiro Crew version, after a run of the script.

### Settings and secrets

Settings follow kiro-remote: `deploy.toml` lists them, `deploy.env` (not committed) holds the values, `deploy settings` copies them into SSM under `/my-shared-kiro-crew/deployment/settings/`, and the pipeline reads them from there.

| Setting | Required | Effect when missing |
| --- | --- | --- |
| `CREW_API_KEY_SECRET_ARN` | Yes | The deploy is refused: without a key the crew cannot connect |
| `ALARM_EMAIL` | No | The construct's alarms have no subscriber |

The secret is created by hand (`aws secretsmanager create-secret --name my-shared-kiro-crew/crew-api-key`) and its value set from the console's **Other hosts** tab. A preflight, as the deploy role, runs `secretsmanager:DescribeSecret` on the ARN and refuses the deploy when the secret does not exist or has no version marked `AWSCURRENT`. `DescribeSecret` shows the versions without the value. The same preflight checks the image (above).

### The pipeline

A copy of kiro-remote's pipeline, trimmed to this repository: CodeConnections to GitHub, CodePipeline V2 with one CodeBuild action running `deploy run`, a deploy role, a read-only smoke role, a freeze flag in SSM, a ledger table, an SNS topic, a GitHub token secret for deployment statuses, and `deploy.toml` naming them all. Its `[target]` names no rollback trigger (ADR `g3dkgf04`, superseding `tzne2ezc`). CloudFormation watches a trigger's alarms during the stack operation too, and the construct's `Connected` alarm, which treats missing data as breaching, goes into alarm while the old instance is gone and the new one installs: every upgrade would roll back, and the first deploy, which creates the alarm, would fail on a trigger that does not exist yet. The deploy itself is the first proof: the group's update completes only on the new instance's success signal, which the bootstrap sends once the relay lease is connected. The pipeline stack is deployed once with `cdk deploy` from `pipeline/` and afterwards only through its own pull requests, deployed by hand.

### Smoke checks

Run as the smoke role, which can read the Auto Scaling group, EC2 instance status and CloudWatch metrics, and nothing on the instance:

| Check | PASS | INFO | FAIL |
| --- | --- | --- | --- |
| One instance in service | Exactly one `InService`, `Healthy` instance | | Zero, or more than one |
| Instance status | System and instance status `ok` | `initializing` or `insufficient-data` | Either is `impaired` |
| Connected | A `Connected` datapoint of 1, polled every 30 seconds for up to 5 minutes | | A datapoint of 0, or none within 5 minutes |

The smoke check is the second proof, after the success signal: it makes the pipeline wait for a `Connected` datapoint rather than for the absence of an alarm, and a failure rolls back to the last good commit and freezes the pipeline. The construct's alarms go to the topic; they fire and recover during every upgrade, and a crew that disconnects later is reported there, not rolled back.

### Steps only a person can do

Done once, in this order, and kept as a checklist in `docs/setup.md`, each step with what you should see:

1. In **AWS Console → Kiro → Shared Crew**, create the crew. The crew's page opens with a **Health** panel showing it not connected.
2. On its **Other hosts** tab, create a Crew API key and copy it. The console shows the key once.
3. Create the secret and put the key in it. `aws secretsmanager describe-secret` lists one version, `AWSCURRENT`.
4. In **AWS Console → Kiro → Controls**, check that MCP tools are **On**.
5. On the crew's **Users** tab, add yourself.
6. Run `scripts/tpm-image.sh` with the latest Amazon Linux 2023 arm64 AMI id in `eu-west-1`, and put the id it prints in `src/main.ts` with a pull request. `aws ec2 describe-images` on that id shows `"TpmSupport": "v2.0"` and `"BootMode": "uefi"`.
7. Create the GitHub token secret for deployment statuses.
8. Run the pipeline's policy simulation, deploy the pipeline from `pipeline/`, and run the simulation again. Both end with every case as expected.
9. In **Developer Tools → Connections**, complete the pending GitHub connection's handshake. Its status turns **Available**.
10. Confirm the SNS subscription email for `ALARM_EMAIL`.
11. Run `deploy settings`. It lists the settings it copied and refuses nothing.
12. Merge to `main`. The pipeline deploys; the crew's **Health** panel shows **Healthy** and **Connected**, and the crew appears in the Kiro Crew desktop app's crew switcher.
13. Run the freeze drill: a pull request that breaks a smoke check, merged on purpose. The run rolls back, freezes and notifies; `deploy unfreeze` after the revert clears it.

## Requirements

| Id | Requirement |
| --- | --- |
| MSC-1 | The stack MUST deploy `SharedKiroCrewHost` into `eu-west-1` in one Availability Zone named by a constant. |
| MSC-2 | The Kiro Crew version MUST be a constant in `src/main.ts`. |
| MSC-3 | The Kiro profile Region MUST be a constant in `src/main.ts`. |
| MSC-4 | The stack MUST read the Crew API key secret's ARN from a setting. |
| MSC-5 | A test MUST fail when a tracked file contains a 12-digit number. |
| MSC-6 | A merge to `main` MUST deploy the stack through the `@nikovirtala/deployment` pipeline. |
| MSC-7 | The preflight MUST refuse the deploy when the secret does not exist or has no `AWSCURRENT` version. |
| MSC-8 | A failed deploy or smoke check MUST freeze the pipeline and roll back to the last good commit. |
| MSC-9 | The pipeline's policy simulation MUST show the smoke role refused reading the instance, the secret's value and the crew's logs. |
| MSC-10 | The smoke checks MUST fail unless the group has exactly one healthy instance in service. |
| MSC-11 | The smoke checks MUST fail when no `Connected` datapoint of 1 arrives within 5 minutes of the deploy. |
| MSC-12 | A template test MUST fail when any security group in the stack has an inbound rule. |
| MSC-13 | `docs/setup.md` MUST list every step only a person can do, each with what they should see. |
| MSC-14 | The stack and the pipeline MUST NOT read the Crew API key's value. |
| MSC-15 | The stack MUST create its own VPC instead of looking up the default one. |
| MSC-16 | The AMI id MUST be a constant in `src/main.ts`. |
| MSC-17 | The instance status check MUST report `initializing` and `insufficient-data` as INFO. |
| MSC-18 | The deployment's `rollback_triggers` MUST be empty. |
| MSC-19 | The stack MUST pass `m9g.large` as the construct's instance type. |
| MSC-20 | The preflight MUST refuse the deploy when the image is not `arm64` with `TpmSupport` `v2.0` and `BootMode` `uefi`. |

## Worked examples

### EX-1: a Kiro Crew upgrade

A pull request changes `KIRO_CREW_VERSION` from `"0.16.0"` to `"0.17.0"`. CI runs `pnpm check`, which includes a snapshot of the synthesized template; the snapshot diff shows the launch template's user data changing and nothing else. After the merge, the pipeline passes the freeze flag and the preflight, deploys, and the construct's rolling update replaces the instance.

**Expected result:** the smoke checks report one instance in service PASS, instance status INFO or PASS, and Connected PASS; `deploy status` shows the commit as the last good one; the GitHub deployment of `production` for the commit is `success`; the crew shows **Connected** in the console.

### EX-2: a key that was never put in the secret

The secret exists but has no value. The preflight's `DescribeSecret` finds no `AWSCURRENT` version.

**Expected result:** the run is refused before anything deploys: nothing is frozen, the topic is told that the secret has no current value, and the GitHub deployment is `error`. After the owner puts the key in the secret, the next merge deploys.

## Alternatives considered

**Do nothing: deploy by hand.** `cdk deploy` from a laptop works for one crew and costs nothing to set up. It also means every upgrade depends on the laptop's credentials and memory, no smoke check runs, and a failed upgrade is noticed when someone opens the app.

**GitHub Actions with OIDC.** A workflow that assumes a deploy role and runs `cdk deploy` is a fraction of the pipeline's code, and a public repository's minutes are free. It has no freeze flag, no rollback to the last good commit and no deployment tasks unless they are rebuilt, which is what `@nikovirtala/deployment` already is.

**The default VPC.** No VPC to create, but `Vpc.fromLookup` writes the account id into `cdk.context.json`, and leaving that file out makes every synth look the VPC up with credentials, CI's snapshot test included.

**A NAT gateway or a NAT instance with a private subnet.** The instance would have no public address. A NAT gateway costs more every hour than the public IPv4 address it replaces; a NAT instance is a second instance to patch. Both protect a host that accepts no inbound connections anyway.

**IPv6 with an egress-only internet gateway.** No public IPv4 address and no NAT cost, but nothing we have found says the relay, the CDN and the installer's sources answer over IPv6.

**The Kiro profile's Region for the host.** Putting the instance in `us-east-1` puts it beside the relay. The crew's latency is to the model and the relay over HTTPS either way, and `eu-west-1` keeps it beside the owner's other workloads.

**Stockholm or Frankfurt.** `eu-north-1` is closest to the owner and hosts kiro-remote, but offers no M9g; staying there means an older generation such as M8g. `eu-central-1` has had M9g since launch, but nothing else of the owner's runs there.

**`m9g.medium`, or the construct's default.** `m9g.medium` (1 vCPU, 4 GiB) halves the cost again but leaves little room beside the memory-search model, and a first install on one vCPU risks the bootstrap timeout; it stays an option once the crew's memory use is known. `m7g.xlarge` is sized for agents working on the host, which this crew's are not.

**Amazon's own Amazon Linux AMI, without NitroTPM.** No script and no image of our own to bump, but no TPM on the host.

## Cross-cutting concerns

**Security.** The repository is public, so settings live in SSM, the key in Secrets Manager, and the image and network are constants rather than lookups. The deploy role can create the construct's resources and describe the secret; the smoke role can only read the group, instance status and metrics. Session Manager access to the instance is the crew's administrative access: only the owner's role has it.

**Privacy.** Every conversation and memory of the crew is on the data volume and its snapshots, in the owner's account.

**Observability.** The pipeline's runs as GitHub deployments of `production`, its SNS topic on failure, the construct's log group and alarms.

**Agents working on this repository** have read-only AWS access, never deploy and never run `deploy run`, `unfreeze`, `forget` or `settings`. A change that needs a person gets the `needs-niko` label and lists the step under "After deploy".

**Decisions recorded as proposed ADRs:** the account (`0nz8gd9j`), the relay lease Region (`j4zx1fcc`), the host Region (`hwwtwsmq`), the network (`qngy775c`), the image as a constant (`ww8s770g`) and copying kiro-remote's pipeline (`tzne2ezc`).

## Open questions

| Id | Question | Recommendation | Decides |
| --- | --- | --- | --- |
| Q-1 | Decided (ADR `j4zx1fcc`): the Kiro profile is in `us-east-1`. | | |
| Q-2 | Withdrawn: the construct's design publishes a `Connected` metric every minute (its CH-32). | | |
| Q-3 | Decided (ADR `0nz8gd9j`): the cloudgardener-dev account. | | |
| Q-4 | Withdrawn: automatic Kiro Crew upgrades are a non-goal for now. | | |
