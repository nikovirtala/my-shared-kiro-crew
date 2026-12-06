# How to set up the crew and the pipeline

This guide gets one shared Kiro Crew running in `eu-west-1`, deployed by a merge to `main`. It lists every step only a person can do, in the order they work, with the command or console path and what you should see. An agent here has read-only AWS access and never runs these; the design is [design/my-shared-crew.md](design/my-shared-crew.md) ("Steps only a person can do"), whose thirteen steps are marked `design step N` below. The design lists the pipeline's bootstrap before the connection handshake and the settings; the bootstrap refuses without both (`scripts/pipeline.sh bootstrap` checks the connection is `AVAILABLE` and the settings are in SSM), so the guide takes them first.

You need: the AWS account the crew goes to, signed in with a profile that may create secrets, SNS subscriptions, CodeConnections, and the pipeline stack's resources (an administrator in a sandbox account is simplest); Node 26 and pnpm from `mise install`; the AWS CLI v2; this repository cloned; and the CDK bootstrap stack in `eu-west-1` (check it in step 0). Commands that name `<profile>` read `AWS_PROFILE`; the account id stays in `deploy.env` and your shell, never in a committed file.

Each step ends with **You should see**. If you do not, stop there.

## Step 0: Check the account is ready

```sh
export AWS_PROFILE=<profile>
aws sts get-caller-identity --query Account --output text
aws cloudformation describe-stacks --region eu-west-1 --stack-name CDKToolkit --query 'Stacks[0].StackStatus' --output text
```

**You should see** the account id of the deployment account (cloudgardener-dev, ADR `0nz8gd9j`), then `CREATE_COMPLETE` or `UPDATE_COMPLETE`. If the second command says the stack does not exist, run `pnpm exec cdk bootstrap aws://<account id>/eu-west-1` first.

## Step 1: Create the crew (design step 1)

In **AWS Console → Kiro → Shared Crew**, in the Region of your Kiro profile (US East (N. Virginia), `us-east-1`, ADR `j4zx1fcc`), create the crew.

**You should see** the crew's page open with a **Health** panel that shows it not connected.

## Step 2: Create a Crew API key (design step 2)

On the crew's **Other hosts** tab, create a Crew API key and copy it. The console shows the key once; keep the page open until step 3 is done.

**You should see** a key you can copy, and the key listed on the tab afterwards without its value.

## Step 3: Create the secret and put the key in it (design step 3)

Create the secret empty, and note its ARN:

```sh
aws secretsmanager create-secret --region eu-west-1 --name my-shared-kiro-crew/crew-api-key \
  --description "The Crew API key of the shared Kiro Crew" --query ARN --output text
```

**You should see** an ARN like `arn:aws:secretsmanager:eu-west-1:<account id>:secret:my-shared-kiro-crew/crew-api-key-AbCdEf`. Copy it: it is `CREW_API_KEY_SECRET_ARN` in step 10.

Put the key in without it reaching your shell history or the process list. `read -s` does not echo or record what you type (the prompt is a separate `printf`, because `read -p` means a coprocess in zsh, macOS's default shell), `printf` is a shell builtin, and `file:///dev/stdin` makes the AWS CLI read the value from the pipe instead of from a command-line argument:

```sh
printf 'Crew API key: '; read -rs CREW_API_KEY; echo
printf %s "$CREW_API_KEY" | aws secretsmanager put-secret-value --region eu-west-1 \
  --secret-id my-shared-kiro-crew/crew-api-key --secret-string file:///dev/stdin --query VersionStages --output text
unset CREW_API_KEY
```

Then check the secret without reading its value:

```sh
aws secretsmanager describe-secret --region eu-west-1 --secret-id my-shared-kiro-crew/crew-api-key \
  --query VersionIdsToStages --output json
```

**You should see** `AWSCURRENT` after the put, and from the describe one version id mapped to `[ "AWSCURRENT" ]`. A secret with no versions is what the preflight refuses (EX-2 in the design): the first merge would be refused until you put the key in.

## Step 4: Check that MCP tools are on (design step 4)

In **AWS Console → Kiro → Controls**, check that MCP tools are **On**.

**You should see** the MCP tools setting **On**.

## Step 5: Add yourself to the crew (design step 5)

On the crew's **Users** tab, add yourself.

**You should see** your user in the list.

## Step 6: Check the Availability Zone offers `m9g.large`

The crew's one subnet and its data volume live in `AVAILABILITY_ZONE` in `src/main.ts` (`eu-west-1c`), and moving it later is a restore from a snapshot. Zone names map to physical zones per account, so check in the deployment account:

```sh
aws ec2 describe-instance-type-offerings --region eu-west-1 --location-type availability-zone \
  --filters Name=instance-type,Values=m9g.large --query 'InstanceTypeOfferings[].Location' --output text
```

**You should see** `eu-west-1c` among the zones listed (in any order). If it is not, change `AVAILABILITY_ZONE` in `src/main.ts` to a listed zone in a pull request before anything is deployed, and run `pnpm exec projen build` to update the template snapshot.

## Step 7: Make the image and set it in `src/main.ts` (design step 6)

The instance needs an image registered for NitroTPM, which Amazon's own are not ([ADR x5ty96pb](adr/decisions/x5ty96pb-run-the-crew-on-m9g-large-from-a-nitrotpm-enabled-image.md)). With no argument the script copies the latest Amazon Linux 2023 arm64 image; give it an image id to use another:

```sh
./scripts/tpm-image.sh
```

**You should see** the script's steps, and at the end the new image id and the line to paste, such as `export const MACHINE_IMAGE_ID = "ami-0123456789abcdef0";`.

Check the image, then change `MACHINE_IMAGE_ID` in `src/main.ts` to that id in a pull request. The template snapshot holds the image id, so run `pnpm exec projen build` and commit the updated `test/__snapshots__` with it. Merge it: nothing is deployed yet, because the pipeline does not exist.

```sh
aws ec2 describe-images --region eu-west-1 --image-ids <the id> \
  --query 'Images[0].[TpmSupport,BootMode,Architecture,State]' --output text
node pipeline/scripts/preflight-image.ts
```

**You should see** `v2.0  uefi  arm64  available`, and from the second command `OK: <the id> is available, arm64, TpmSupport v2.0 and BootMode uefi`. Before the pull request, the second command prints `REFUSED:` and says to run `scripts/tpm-image.sh`: that is the same refusal the pipeline makes.

## Step 8: Create the GitHub token secret (design step 7)

The pipeline records each run as a GitHub deployment. In GitHub, **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**: repository access to `nikovirtala/my-shared-kiro-crew` only, the repository permission **Deployments: Read and write**, and nothing else. Then put it in a secret the same way as the key:

```sh
printf 'GitHub token: '; read -rs GITHUB_TOKEN; echo
printf %s "$GITHUB_TOKEN" | aws secretsmanager create-secret --region eu-west-1 \
  --name my-shared-kiro-crew/deployment/github-token --secret-string file:///dev/stdin --query Name --output text
unset GITHUB_TOKEN
```

**You should see** `my-shared-kiro-crew/deployment/github-token`. Without this secret the pipeline deploys as usual and records no GitHub deployment, and its log says so.

## Step 9: Create the connection and finish its handshake (design step 9)

CloudFormation can only create a connection `PENDING`; the handshake is a click in the console.

```sh
aws codeconnections create-connection --region eu-west-1 --provider-type GitHub \
  --connection-name my-shared-kiro-crew-github --query ConnectionArn --output text
```

Then in **AWS Console → Developer Tools → Settings → Connections → `my-shared-kiro-crew-github` → Update pending connection**, install or select the AWS Connector for GitHub app for `nikovirtala/my-shared-kiro-crew` only, and choose **Connect**.

**You should see** the ARN (`arn:aws:codeconnections:eu-west-1:<account id>:connection/<id>`; copy it for step 11) and, after the handshake, the connection's status **Available**.

## Step 10: Write `deploy.env` and copy the settings into SSM (design step 11)

```sh
cp deploy.env.example deploy.env
$EDITOR deploy.env       # AWS_PROFILE, AWS_ACCOUNT_ID, CREW_API_KEY_SECRET_ARN, and ALARM_EMAIL if you want the alarms by mail
./scripts/pipeline.sh settings
```

`deploy.env` is gitignored. `AWS_ACCOUNT_ID` is the account id from step 0, and `CREW_API_KEY_SECRET_ARN` the ARN from step 3. `pipeline.sh` refuses to run against another account than `AWS_ACCOUNT_ID`.

**You should see** `Copied 2 setting(s) from .../deploy.env to SSM: CREW_API_KEY_SECRET_ARN, ALARM_EMAIL` (one setting when `ALARM_EMAIL` is blank), and no refusal. A malformed ARN or a missing one is refused with the setting named, and nothing is written.

## Step 11: Check the roles, deploy the pipeline and check the roles again (design step 8)

The first command evaluates the pipeline's roles with IAM's own engine before they exist; the second deploys the pipeline stack; the third evaluates the deployed roles. Use your own account's connection ARN from step 9.

```sh
./scripts/pipeline.sh simulate
./scripts/pipeline.sh bootstrap --connection-arn <the connection ARN> --alarm-email <you@example.com>
./scripts/pipeline.sh simulate --deployed
```

**You should see** from each simulation `OK: <n> policy decisions and <m> trust decisions match`, with the smoke role refused `ssm:StartSession`, `ssm:SendCommand`, `secretsmanager:GetSecretValue` on the key's secret, and `logs:GetLogEvents` and `logs:FilterLogEvents` on the crew's log group; and from the bootstrap `MySharedKiroCrewPipelineStack` deployed with its outputs (the pipeline `my-shared-kiro-crew-deploy`, the ledger table, the topic). Any `MISMATCH` line names the case: do not go on. The pipeline stack is deployed from `pipeline/` and afterwards only by hand again, never by the pipeline itself.

## Step 12: Confirm the pipeline topic's email subscription (design step 10, first topic)

`--alarm-email` subscribed that address to the topic `my-shared-kiro-crew-deployment`. Open the mail from AWS Notifications and choose **Confirm subscription**.

**You should see** the confirmation page, and in **AWS Console → SNS → Subscriptions** the subscription **Confirmed**.

## Step 13: Merge to `main`: the first run (design step 12)

Merging starts a run. If the pipeline was deployed after the last merge, press **Release change** on the pipeline `my-shared-kiro-crew-deploy` in **Developer Tools → Pipelines**.

```sh
./scripts/pipeline.sh dry-run
```

**You should see** from `dry-run` before you merge: `Not frozen.`, `Settings: 2 set, none missing` and `A run now would deploy (after the checks, the synth and the preflight).` Then read the run in the log group `/aws/codebuild/my-shared-kiro-crew-deploy-run` (**CloudWatch → Log groups**, or the build in **Developer Tools → Builds**): the freeze check, `mise install`, `pnpm check`, the settings and the three preflights passing, the synth, `rollback triggers (...): none`, `cdk deploy` of `MySharedKiroCrew`, `smoke: the checks (read-only role)`, and at the end `DONE: <commit> is the last good commit; no deployment task was pending.` The first deploy creates the instance and installs the crew on it, which takes several minutes, and the smoke check then waits up to 5 minutes for the `Connected` metric. The GitHub deployment of `production` for the commit shows **Active**; `./scripts/pipeline.sh status` shows the commit as the last good one.

If the first deploy fails, the run freezes the pipeline and has nothing to roll back to. CloudFormation rolls the failed create back, which deletes the stack's resources, including the instance and the construct's bootstrap-status parameter (an `AWS::SSM::Parameter` of the same stack). So after a failed first create, step 15's parameter is gone. What survives is the construct's log group (retained), whose name starts with `MySharedKiroCrew-CrewLogGroup`, and the empty data volume (retained). Before it signals the failure, the bootstrap writes its reason to the stream `<instance id>/failure` in that log group, whichever step failed, so read that stream:

```sh
GROUP=$(aws logs describe-log-groups --region eu-west-1 --log-group-name-prefix MySharedKiroCrew-CrewLogGroup \
  --query 'logGroups[0].logGroupName' --output text)
STREAM=$(aws logs describe-log-streams --region eu-west-1 --log-group-name "$GROUP" --order-by LastEventTime \
  --descending --query "logStreams[?ends_with(logStreamName, '/failure')] | [0].logStreamName" --output text)
echo "$STREAM"
aws logs get-log-events --region eu-west-1 --log-group-name "$GROUP" --log-stream-name "$STREAM" --limit 50 \
  --query 'events[].message' --output text
```

**You should see** the stream's name, `i-.../failure` (or `<host name>-<boot id>/failure` when the instance could not read its own id), and its event: `failed: <the reason>`, the last line of the log that looked like an error, and the end of the bootstrap's log. Once the CloudWatch agent had started, the streams `<instance id>/bootstrap` and `<instance id>/gateway` hold the whole bootstrap log and the gateway's output: run the last command with either name for more. If the second command prints `None`, the bootstrap never reached its failure step (the instance did not start, or its user data failed before the script ran): what is left then is the build log (step 13's log group) and the stack's events (`aws cloudformation describe-stack-events --region eu-west-1 --stack-name MySharedKiroCrew`, or the stack's **Events** tab).

After a failed update, not a failed create, the stack and the parameter stay, and the parameter holds the reason: read it as in step 15.

CloudFormation cannot update a stack left in `ROLLBACK_COMPLETE`. Fix the cause, then delete the stack, delete the empty data volume the failed create left (the construct retains it, and a second deploy would make another), unfreeze, and release the change again:

```sh
aws cloudformation delete-stack --region eu-west-1 --stack-name MySharedKiroCrew
aws cloudformation wait stack-delete-complete --region eu-west-1 --stack-name MySharedKiroCrew
aws ec2 describe-volumes --region eu-west-1 --filters Name=tag:KiroCrewHost,Values=MySharedKiroCrew/Crew \
  --query 'Volumes[].[VolumeId,State,Size]' --output text
```

**You should see** one line: `vol-... available 50` (the construct's default size). Delete the volume only if it is `available` (attached to nothing) and this was a failed first create, because the volume of a crew that ran holds its state:

```sh
aws ec2 delete-volume --region eu-west-1 --volume-id <the volume id>
./scripts/pipeline.sh unfreeze
```

**You should see** no output from `delete-volume`, and `aws ec2 describe-volumes` with the same filter printing nothing.

## Step 14: Confirm the crew stack's alarm topic (design step 10, second topic)

The first deploy created the crew stack's own alarm topic, which carries the construct's `Connected` and no-instance alarms, with `ALARM_EMAIL` subscribed. Skip this step if you left `ALARM_EMAIL` blank. Open the mail from AWS Notifications (the topic `Shared Kiro Crew alarms`) and choose **Confirm subscription**.

**You should see** the subscription **Confirmed** in **SNS → Subscriptions**. These alarms fire and recover during every upgrade, so expect an alarm mail and its recovery for each one.

## Step 15: Check the crew is connected (design step 12)

```sh
aws ssm get-parameter --region eu-west-1 --name /MySharedKiroCrew/Crew/bootstrap-status \
  --query Parameter.Value --output text
```

**You should see** `connected: <Kiro Crew version> <time>`. In **AWS Console → Kiro → Shared Crew**, the crew's **Health** panel shows **Healthy** and **Connected**, and the crew appears in the Kiro Crew desktop app's crew switcher. If the parameter holds a reason instead, that is why the bootstrap failed.

## Step 16: Run the freeze drill (design step 13)

The drill proves the rollback and the freeze once. Open a pull request that makes a smoke check fail on purpose, passing `pnpm check`, by adding to the end of `pipeline/src/smoke/checks.ts`:

```ts
CHECKS.push({
    task: "crew",
    name: "a drill: this check fails on purpose",
    run: ({ add }) => add("crew", "a drill: this check fails on purpose", "FAIL", "remove me"),
});
```

Merge it. **You should see** the run deploy it, the smoke stage fail on `FAIL crew a drill: this check fails on purpose (remove me)`, the freeze flag set, and then `rolled back: the last good commit <sha> is deployed again`, a mail from the pipeline topic, and the run ending `rolled-back`. The GitHub deployment of the drill commit shows **Failure**, the one before stays **Active**, and `./scripts/pipeline.sh status` says the pipeline is frozen, with the reason. The crew keeps running on the last good commit.

Now revert the drill commit and merge the revert: that run stops at the flag (`PIPELINE FROZEN: nothing was deployed, checked or run.`). Then:

```sh
./scripts/pipeline.sh unfreeze
```

and press **Release change** (or merge anything). **You should see** `Not frozen: merges to main deploy.` from `./scripts/pipeline.sh status`, and the revert deploy with its smoke checks passing.

The setup is done. Task 1.3 of the [plan](plan/my-shared-crew.md) is these steps; the pipeline's day-to-day is in [pipeline.md](pipeline.md).

## Sources

- [Design: the pipeline, smoke checks, settings and secrets, the image, steps only a person can do](design/my-shared-crew.md), requirements MSC-7, MSC-13 and MSC-20, and EX-2
- [ADR g3dkgf04](adr/decisions/g3dkgf04-copy-kiro-remotes-deployment-pipeline-without-a-rollback.md), [ADR x5ty96pb](adr/decisions/x5ty96pb-run-the-crew-on-m9g-large-from-a-nitrotpm-enabled-image.md), [ADR j4zx1fcc](adr/decisions/j4zx1fcc-take-the-crews-relay-lease-in-us-east-1.md), [ADR 0nz8gd9j](adr/decisions/0nz8gd9j-deploy-the-crew-to-the-cloudgardener-dev-account.md)
- [pipeline.md](pipeline.md), `deploy.toml`, `deploy.env.example`, `scripts/pipeline.sh`, `scripts/tpm-image.sh`
- [Shared Kiro Crew](https://kiro.dev/docs/crew/shared-crews/)
