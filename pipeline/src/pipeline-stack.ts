import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as codepipeline from "aws-cdk-lib/aws-codepipeline";
import * as cpActions from "aws-cdk-lib/aws-codepipeline-actions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";
import {
    BUILD_PROJECT_NAME,
    CDK_QUALIFIER,
    FREEZE_PARAMETER,
    GITHUB_TOKEN_SECRET,
    LEDGER_TABLE_NAME,
    NOTIFY_TOPIC_NAME,
    PIPELINE_NAME,
    ROLE_NAMES,
    SECRET_NAME,
    SERVICE_STACK_NAME,
    SETTINGS_PREFIX,
    TASK_ROLE_PREFIX,
} from "./names.ts";
import type { PipelineConfig } from "./pipeline-config.ts";
import { TASK_ROLES } from "./task-roles.ts";

export interface PipelineStackProps extends cdk.StackProps {
    readonly config: PipelineConfig;
}

/** The mise version the build installs its toolchain with (Node, pnpm and ShellCheck from `mise.toml`). A bump is a reviewed change. */
export const MISE_VERSION = "v2026.12.4";

/**
 * The deploy pipeline of MySharedKiroCrew (docs/pipeline.md), on @nikovirtala/deployment.
 *
 * Its own CDK app and stack, deployed by hand once, so a deploy of the crew never touches it and a
 * destroy of the crew never takes the pipeline, its ledger or its settings with it. Nothing here
 * references the crew's stack: its resources are reached by their names.
 *
 *   GitHub (push to main) -> CodeConnections -> CodePipeline V2, SUPERSEDED -> one stage, one CodeBuild action
 *
 * The build is one process (`deploy run`) that assumes a separate role for each kind of work, so the
 * build's own role can deploy nothing and read no data:
 *   runner  the build's service role: the settings, the freeze flag, the ledger, the topic, the GitHub token, sts:AssumeRole
 *   deploy  `cdk deploy` of the crew (through the CDK bootstrap roles), and the preflights' reads
 *   smoke   read-only, and nothing on the instance (`smoke/checks.ts`)
 *   task    one role per deployment task (`task-roles.ts`; none yet)
 *
 * Copied from kiro-remote's PipelineStack. What differs, and why: one service stack and no DNS stack; the
 * preflights read one secret by name and one image (`DescribeImages` has no resource-level permission); the
 * smoke role reads the group, instance status and metrics; no Docker, because this repository builds no
 * image; no monitoring time, because there is no rollback trigger (ADR g3dkgf04).
 */
export class PipelineStack extends cdk.Stack {
    public readonly ledger: dynamodb.Table;
    public readonly pipeline: codepipeline.Pipeline;
    public readonly project: codebuild.PipelineProject;
    public readonly topic: sns.Topic;
    public readonly roles: Record<keyof typeof ROLE_NAMES, iam.Role> & { tasks: iam.Role[] };

    constructor(scope: Construct, id: string, props: PipelineStackProps) {
        super(scope, id, props);
        const { config } = props;
        cdk.Tags.of(this).add("project", "my-shared-kiro-crew");
        cdk.Tags.of(this).add("component", "deploy-pipeline");
        const account = this.account;
        const region = this.region;
        const [owner = "", repo = ""] = config.repository.split("/");

        // ---- The ledger ---------------------------------------------------------------------------
        // Retained, with point-in-time recovery: it is what stops a deployment task from running twice.
        this.ledger = new dynamodb.Table(this, "Ledger", {
            tableName: LEDGER_TABLE_NAME,
            partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
            sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
            deletionProtection: true,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });

        // ---- Where a failed run says so -----------------------------------------------------------
        this.topic = new sns.Topic(this, "Notify", {
            topicName: NOTIFY_TOPIC_NAME,
            displayName: "my-shared-kiro-crew deploy pipeline",
            enforceSSL: true,
        });
        if (config.alarmEmail) this.topic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));

        // ---- The roles ----------------------------------------------------------------------------
        const roleArn = (name: string): string => `arn:aws:iam::${account}:role/${name}`;
        const parameter = (name: string): string => `arn:aws:ssm:${region}:${account}:parameter${name}`;
        const runnerArn = roleArn(ROLE_NAMES.runner);

        const runner = new iam.Role(this, "Runner", {
            roleName: ROLE_NAMES.runner,
            description:
                "The deploy pipeline's build. It deploys nothing and reads no data: it keeps the ledger and the freeze flag, publishes to the pipeline's topic and assumes the roles that do the work.",
            assumedBy: new iam.ServicePrincipal("codebuild.amazonaws.com"),
            inlinePolicies: {
                Policy: new iam.PolicyDocument({
                    statements: [
                        new iam.PolicyStatement({
                            sid: "ReadSettings",
                            actions: ["ssm:GetParametersByPath", "ssm:GetParameter"],
                            resources: [
                                parameter(SETTINGS_PREFIX.replace(/\/$/, "")),
                                parameter(`${SETTINGS_PREFIX}*`),
                            ],
                        }),
                        // Read and set the freeze flag. Not delete: only a person clears it.
                        new iam.PolicyStatement({
                            sid: "FreezeFlag",
                            actions: ["ssm:GetParameter", "ssm:PutParameter"],
                            resources: [parameter(FREEZE_PARAMETER)],
                        }),
                        // No DeleteItem: a ledger entry is removed by a person (`deploy forget`), never by the build.
                        new iam.PolicyStatement({
                            sid: "Ledger",
                            actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:Scan"],
                            resources: [this.ledger.tableArn],
                        }),
                        new iam.PolicyStatement({
                            sid: "Notify",
                            actions: ["sns:Publish"],
                            resources: [this.topic.topicArn],
                        }),
                        // The token that records the run as a GitHub deployment. Its value only; it can change nothing else.
                        new iam.PolicyStatement({
                            sid: "GitHubDeploymentsToken",
                            actions: ["secretsmanager:GetSecretValue"],
                            resources: [
                                `arn:aws:secretsmanager:${region}:${account}:secret:${GITHUB_TOKEN_SECRET}-??????`,
                            ],
                        }),
                        new iam.PolicyStatement({
                            sid: "AssumeTheWorkRoles",
                            actions: ["sts:AssumeRole"],
                            resources: [
                                roleArn(ROLE_NAMES.deploy),
                                roleArn(ROLE_NAMES.smoke),
                                roleArn(`${TASK_ROLE_PREFIX}*`),
                            ],
                        }),
                        new iam.PolicyStatement({
                            sid: "CloneTheRepository",
                            actions: [
                                "codeconnections:UseConnection",
                                "codeconnections:GetConnectionToken",
                                "codeconnections:GetConnection",
                                "codestar-connections:UseConnection",
                                "codestar-connections:GetConnectionToken",
                                "codestar-connections:GetConnection",
                            ],
                            resources: [
                                config.connectionArn,
                                config.connectionArn.replace(":codeconnections:", ":codestar-connections:"),
                            ],
                        }),
                    ],
                }),
            },
        });

        // Trusted by the runner role only: the other roles name it as their one principal, so the agent's
        // read-only role and everyone else are refused by the roles' trust.
        const role = (cid: string, name: string, description: string, statements: iam.PolicyStatement[]): iam.Role => {
            const r = new iam.Role(this, cid, {
                roleName: name,
                description,
                assumedBy: new iam.ArnPrincipal(runnerArn),
                maxSessionDuration: cdk.Duration.hours(1),
                inlinePolicies: { Policy: new iam.PolicyDocument({ statements }) },
            });
            r.node.addDependency(runner);
            return r;
        };

        const cdkBootstrapRole = (kind: string): string =>
            `arn:aws:iam::${account}:role/cdk-${CDK_QUALIFIER}-${kind}-role-${account}-${region}`;
        const deploy = role(
            "Deploy",
            ROLE_NAMES.deploy,
            `Runs \`cdk deploy\` of ${SERVICE_STACK_NAME} through the CDK bootstrap roles, and reads what the preflights check: the Crew API key secret's versions (never its value) and the instance image.`,
            deployStatements({ account, region }, cdkBootstrapRole),
        );
        const smoke = role(
            "Smoke",
            ROLE_NAMES.smoke,
            "Read-only, for the smoke checks and the stack outputs tasks ask for: the stack, the Auto Scaling group, instance status and CloudWatch metrics. It has nothing on the instance: no Session Manager, no Run Command, no secret value, no log event.",
            smokeStatements({ account, region }),
        );
        const tasks = TASK_ROLES.map((def) =>
            role(`Task-${def.name}`, def.name, def.description, def.statements({ account, region })),
        );
        this.roles = { runner, deploy, smoke, tasks };

        // ---- The build ----------------------------------------------------------------------------
        const logGroup = new logs.LogGroup(this, "BuildLogs", {
            logGroupName: `/aws/codebuild/${BUILD_PROJECT_NAME}`,
            // What checks and tasks print stays here: nothing leaves the account.
            retention: logs.RetentionDays.SIX_MONTHS,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        this.project = new codebuild.PipelineProject(this, "Build", {
            projectName: BUILD_PROJECT_NAME,
            description:
                "One run of the my-shared-kiro-crew deploy pipeline: check, deploy, smoke, tasks, roll back and freeze on failure.",
            role: runner,
            // ARM, as kiro-remote's: the instance runs on Graviton, and no step needs Docker here.
            environment: {
                buildImage: codebuild.LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
                computeType: codebuild.ComputeType.MEDIUM,
                // The host under the image: Amazon Linux 2023 (kernel 6), as the image is. Without it CodeBuild runs the
                // build on an Amazon Linux 2 host and recommends moving. A named kernel, not LATEST, so a change of
                // host is a reviewed diff like any other.
                hostKernel: codebuild.HostKernel.LINUX_KERNEL_6,
            },
            timeout: cdk.Duration.minutes(90),
            logging: { cloudWatch: { logGroup } },
            buildSpec: codebuild.BuildSpec.fromObject(buildSpec(config.repository)),
        });

        // ---- The pipeline -------------------------------------------------------------------------
        const sourceOutput = new codepipeline.Artifact("Source");
        const source = new cpActions.CodeStarConnectionsSourceAction({
            actionName: "GitHub",
            owner,
            repo,
            branch: config.branch,
            connectionArn: config.connectionArn,
            output: sourceOutput,
            // A zip, not CodeBuild's clone: this repository's objects are SHA-256, and CodeBuild's own source
            // download cannot read a SHA-256 repository ("pkt-line 3: no space after hash"). The build clones
            // the history itself, with the image's git (buildSpec, step 2), because the rollback checks out the
            // last good commit.
            codeBuildCloneOutput: false,
            // The trigger below says when to start; the action does not also detect changes.
            triggerOnPush: false,
        });
        this.pipeline = new codepipeline.Pipeline(this, "Pipeline", {
            pipelineName: PIPELINE_NAME,
            pipelineType: codepipeline.PipelineType.V2,
            // One execution in the Deploy stage at a time, and a waiting one is replaced by a newer one.
            // Tasks come from the ledger, not from the commit that added them, so skipping an intermediate
            // commit loses nothing, and the tip is what gets deployed.
            executionMode: codepipeline.ExecutionMode.SUPERSEDED,
            restartExecutionOnUpdate: false,
            triggers: [
                {
                    providerType: codepipeline.ProviderType.CODE_STAR_SOURCE_CONNECTION,
                    gitConfiguration: {
                        sourceAction: source,
                        pushFilter: [{ branchesIncludes: [config.branch] }],
                    },
                },
            ],
            stages: [
                { stageName: "Source", actions: [source] },
                {
                    stageName: "Deploy",
                    actions: [
                        new cpActions.CodeBuildAction({
                            actionName: "CheckDeploySmokeTasks",
                            project: this.project,
                            input: sourceOutput,
                            environmentVariables: {
                                COMMIT_ID: { value: source.variables.commitId },
                                EXECUTION_ID: { value: codepipeline.GlobalVariables.executionId },
                            },
                        }),
                    ],
                },
            ],
        });

        // ---- The backstop -------------------------------------------------------------------------
        // The run reports what it knows to the topic itself. This is for a build that dies before it
        // can (a failed install or check, an expired connection).
        const failed = new cloudwatch.Alarm(this, "AlarmBuildFailed", {
            alarmName: "my-shared-kiro-crew-deploy-pipeline-build-failed",
            alarmDescription:
                "A run of the my-shared-kiro-crew deploy pipeline failed: a failed check, a refused deploy, a rollback, a frozen pipeline or a build that crashed. Read the run's output first (docs/pipeline.md).",
            metric: this.project.metricFailedBuilds({
                period: cdk.Duration.minutes(5),
                statistic: "Sum",
            }),
            threshold: 1,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        failed.addAlarmAction(new cwActions.SnsAction(this.topic));

        new cdk.CfnOutput(this, "PipelineName", { value: this.pipeline.pipelineName });
        new cdk.CfnOutput(this, "LedgerTableName", { value: this.ledger.tableName });
        new cdk.CfnOutput(this, "NotifyTopicArn", { value: this.topic.topicArn });
        new cdk.CfnOutput(this, "RunnerRoleArn", { value: runner.roleArn });
        new cdk.CfnOutput(this, "BuildLogGroup", { value: logGroup.logGroupName });
    }
}

type Where = { account: string; region: string };

/** The crew's stack, by name: the one stack the pipeline deploys and reads. */
const serviceStackArn = ({ account, region }: Where): string =>
    `arn:aws:cloudformation:${region}:${account}:stack/${SERVICE_STACK_NAME}/*`;

/**
 * The deploy role: the CDK bootstrap roles, and the preflights' reads (deploy.toml): the Crew API key
 * secret's versions and the instance image.
 */
export function deployStatements(
    { account, region }: Where,
    bootstrapRole: (kind: string) => string,
): iam.PolicyStatement[] {
    return [
        new iam.PolicyStatement({
            sid: "CdkBootstrapRoles",
            actions: ["sts:AssumeRole"],
            resources: ["deploy", "file-publishing", "image-publishing", "lookup"].map(bootstrapRole),
        }),
        // The secret setting's preflight (MSC-7): the secret exists and has an AWSCURRENT version. DescribeSecret
        // lists the versions and their stages, never the value (MSC-14). The name only: Secrets Manager appends
        // six characters to it.
        new iam.PolicyStatement({
            sid: "PreflightSecret",
            actions: ["secretsmanager:DescribeSecret"],
            resources: [`arn:aws:secretsmanager:${region}:${account}:secret:${SECRET_NAME}-??????`],
        }),
        // The image preflight (MSC-20). DescribeImages has no resource-level permission.
        new iam.PolicyStatement({
            sid: "PreflightImage",
            actions: ["ec2:DescribeImages"],
            resources: ["*"],
        }),
    ];
}

/**
 * The smoke role: exactly what the checks call (`smoke/checks.ts`), and nothing on the instance. None of
 * these Describe and Get calls has a resource-level permission, except the stack's.
 */
export function smokeStatements({ account, region }: Where): iam.PolicyStatement[] {
    return [
        // The stack's outputs (the group's name) and status.
        new iam.PolicyStatement({
            sid: "DescribeTheStack",
            actions: ["cloudformation:DescribeStacks"],
            resources: [serviceStackArn({ account, region })],
        }),
        // The group's instances, their lifecycle state and health.
        new iam.PolicyStatement({
            sid: "DescribeTheGroup",
            actions: ["autoscaling:DescribeAutoScalingGroups"],
            resources: ["*"],
        }),
        // The instance's system and instance status checks. Not its console output, its data or a shell.
        new iam.PolicyStatement({
            sid: "DescribeTheInstanceStatus",
            actions: ["ec2:DescribeInstanceStatus"],
            resources: ["*"],
        }),
        // The `Connected` metric: numbers per period, never a log line.
        new iam.PolicyStatement({
            sid: "ReadTheConnectedMetric",
            actions: ["cloudwatch:GetMetricStatistics"],
            resources: ["*"],
        }),
    ];
}

/** The build, in order. Kept here (not in a file of the repo) so a commit cannot change what the pipeline's role runs before the checks. */
export function buildSpec(repository = "nikovirtala/my-shared-kiro-crew"): Record<string, unknown> {
    return {
        version: "0.2",
        env: { variables: { CI: "true", MISE_YES: "1", MISE_VERSION } },
        phases: {
            install: {
                commands: [
                    // 1. The freeze flag, before anything is installed or run. Fails closed: if it cannot be read, it is frozen.
                    `if aws ssm get-parameter --name ${FREEZE_PARAMETER} --query Parameter.Value --output text > /tmp/frozen 2> /tmp/frozen.err; then echo "PIPELINE FROZEN: nothing was deployed, checked or run."; cat /tmp/frozen; echo "After fixing it, clear the flag with: ./scripts/pipeline.sh unfreeze"; exit 1; fi`,
                    `if ! grep -q ParameterNotFound /tmp/frozen.err; then echo "PIPELINE FROZEN: the freeze flag could not be read, so it is treated as set:"; cat /tmp/frozen.err; exit 1; fi`,
                    // 2. The history, under the source the pipeline passed. The source action hands over a zip, because
                    // CodeBuild's own download cannot read this SHA-256 repository; the rollback needs the history, so the
                    // image's git clones the public repository and checks out exactly the commit the pipeline started
                    // with. A private repository would need the connection's credentials here.
                    "git --version",
                    `git clone --quiet --no-checkout https://github.com/${repository}.git /tmp/history`,
                    'mv /tmp/history/.git "$CODEBUILD_SRC_DIR/.git"',
                    'git -C "$CODEBUILD_SRC_DIR" reset --quiet --hard "$COMMIT_ID"',
                    'test "$(git -C "$CODEBUILD_SRC_DIR" rev-parse HEAD)" = "$COMMIT_ID" || { echo "the clone is not at $COMMIT_ID"; exit 1; }',
                    'echo "source: $(git -C "$CODEBUILD_SRC_DIR" rev-parse --show-object-format) history at $COMMIT_ID"',
                    // 3. Node, pnpm and ShellCheck, as mise.toml pins them for everyone.
                    "curl -fsSL https://mise.run | sh",
                    'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"',
                    "mise install",
                ],
            },
            pre_build: {
                commands: [
                    'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"',
                    "node --version && pnpm --version",
                    "pnpm install --frozen-lockfile",
                    // 4. The project's build with its tests (the `check` task in .projenrc.ts: projen's build without
                    // the steps that write files or install Homebrew), so a commit that would not pass never deploys.
                    "pnpm check",
                ],
            },
            build: {
                commands: [
                    'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"',
                    // 5 onwards: settings, preflights, synth, deploy, smoke, tasks, rollback, freeze, ledger (deploy.toml).
                    "pnpm exec deploy run",
                ],
            },
        },
    };
}
