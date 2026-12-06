import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Match } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { REGION as CREW_REGION, createApp, STACK_NAME } from "../../src/main.ts";
import { FIXED_SETTINGS } from "../../test/template.ts";
import {
    FREEZE_PARAMETER,
    GITHUB_TOKEN_SECRET,
    LEDGER_TABLE_NAME,
    NOTIFY_TOPIC_NAME,
    PIPELINE_NAME,
    REGION,
    ROLE_NAMES,
    SECRET_NAME,
    TASK_ROLE_PREFIX,
} from "../src/names.ts";
import { PLACEHOLDER_CONNECTION_ARN } from "../src/pipeline-config.ts";
import { buildSpec, MISE_VERSION } from "../src/pipeline-stack.ts";
import { actionsOf, config, FAKE_ACCOUNT, ROOT, roleStatements, synthPipeline } from "./helpers.ts";

describe("MSC-6: a push to main deploys this repository's stack through the @nikovirtala/deployment pipeline", () => {
    const { template } = synthPipeline();

    it("MSC-6: is CodePipeline V2, SUPERSEDED, with a source from CodeConnections on main and one CodeBuild action", () => {
        template.hasResourceProperties("AWS::CodePipeline::Pipeline", {
            Name: PIPELINE_NAME,
            PipelineType: "V2",
            ExecutionMode: "SUPERSEDED",
            Stages: [
                {
                    Name: "Source",
                    Actions: [
                        Match.objectLike({
                            ActionTypeId: Match.objectLike({ Provider: "CodeStarSourceConnection" }),
                            Configuration: Match.objectLike({
                                ConnectionArn: PLACEHOLDER_CONNECTION_ARN,
                                FullRepositoryId: "nikovirtala/my-shared-kiro-crew",
                                BranchName: "main",
                                // A zip, the default, so no format is named: CodeBuild's own clone cannot read
                                // this SHA-256 repository. The build clones the history itself (MSC-8 below).
                                OutputArtifactFormat: Match.absent(),
                            }),
                        }),
                    ],
                },
                {
                    Name: "Deploy",
                    Actions: [Match.objectLike({ ActionTypeId: Match.objectLike({ Provider: "CodeBuild" }) })],
                },
            ],
            Triggers: [
                Match.objectLike({
                    ProviderType: "CodeStarSourceConnection",
                    GitConfiguration: Match.objectLike({ Push: [{ Branches: { Includes: ["main"] } }] }),
                }),
            ],
        });
    });

    it("MSC-6: runs `deploy run` after the project's check, and deploy.toml names the one stack the crew's app makes", () => {
        const phases = (buildSpec() as { phases: Record<string, { commands: string[] }> }).phases;
        const all = [
            ...(phases.install?.commands ?? []),
            ...(phases.pre_build?.commands ?? []),
            ...(phases.build?.commands ?? []),
        ];
        const at = (needle: string): number => all.findIndex((c) => c.includes(needle));
        expect(at("pnpm check")).toBeGreaterThan(at("pnpm install --frozen-lockfile"));
        expect(at("exec deploy run")).toBeGreaterThan(at("pnpm check"));

        expect(config.raw.target.stacks).toEqual([STACK_NAME]);
        expect(config.raw.project.repository).toBe("nikovirtala/my-shared-kiro-crew");
        // The stack deploy.toml names is the one src/main.ts synthesizes, and no other.
        const { app } = createApp({ context: FIXED_SETTINGS });
        expect(app.node.children.map((c) => c.node.id)).toEqual([STACK_NAME]);
        expect(CREW_REGION).toBe(REGION);
    });

    it("MSC-6: installs the toolchain with the pinned mise, and builds without Docker on ARM", () => {
        expect(MISE_VERSION).toMatch(/^v\d{4}\.\d+\.\d+$/);
        template.hasResourceProperties("AWS::CodeBuild::Project", {
            Environment: Match.objectLike({ Type: "ARM_CONTAINER", PrivilegedMode: false }),
        });
    });

    it("keeps the ledger through any destroy: retained, deletion-protected, with point-in-time recovery", () => {
        template.hasResource("AWS::DynamoDB::Table", {
            DeletionPolicy: "Retain",
            Properties: Match.objectLike({
                TableName: LEDGER_TABLE_NAME,
                DeletionProtectionEnabled: true,
                PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
            }),
        });
    });

    it("references nothing of the crew's stack, so the crew's deploy never touches the pipeline", () => {
        expect(JSON.stringify(template.toJSON())).not.toContain("Fn::ImportValue");
    });

    it("subscribes the notification email only when one is given", () => {
        template.resourceCountIs("AWS::SNS::Subscription", 0);
        synthPipeline({ pipelineAlarmEmail: "ops@example.com" }).template.hasResourceProperties(
            "AWS::SNS::Subscription",
            {
                Protocol: "email",
                Endpoint: "ops@example.com",
            },
        );
    });

    it("alarms on a failed build, into the pipeline's topic", () => {
        template.hasResourceProperties("AWS::CloudWatch::Alarm", {
            AlarmName: "my-shared-kiro-crew-deploy-pipeline-build-failed",
            MetricName: "FailedBuilds",
            Namespace: "AWS/CodeBuild",
            TreatMissingData: "notBreaching",
        });
        template.hasResourceProperties("AWS::SNS::Topic", { TopicName: NOTIFY_TOPIC_NAME });
    });

    it("synthesizes without an account, and holds no account id, only the placeholder connection's zeros", () => {
        const text = JSON.stringify(synthPipeline({}, null).template.toJSON());
        // The placeholder connection's zeros are the only 12-digit run; none is an account id.
        expect(new Set(text.match(/\b\d{12}\b/g) ?? [])).toEqual(new Set(["0".repeat(12)]));
        expect(text).not.toContain(FAKE_ACCOUNT);
    });
});

describe("MSC-8: the stack and deploy.toml wire the freeze flag and the rollback", () => {
    const { template } = synthPipeline();

    it("runs the build on an Amazon Linux 2023 host (kernel 6), named, not LATEST", () => {
        template.hasResourceProperties("AWS::CodeBuild::Project", {
            Environment: Match.objectLike({ HostKernel: "LINUX_KERNEL_6" }),
        });
    });

    it("MSC-8: clones the history at exactly the pipeline's commit, which the rollback's worktree needs", () => {
        const install =
            (buildSpec("owner/name") as { phases: Record<string, { commands: string[] }> }).phases.install?.commands ??
            [];
        const clone = install.findIndex((c) => c.startsWith("git clone"));
        expect(install[clone]).toBe("git clone --quiet --no-checkout https://github.com/owner/name.git /tmp/history");
        expect(install[clone]).not.toContain("--depth");
        expect(install.slice(clone)).toEqual(
            expect.arrayContaining([
                'mv /tmp/history/.git "$CODEBUILD_SRC_DIR/.git"',
                'git -C "$CODEBUILD_SRC_DIR" reset --quiet --hard "$COMMIT_ID"',
            ]),
        );
        expect(install.find((c) => c.includes("rev-parse HEAD"))).toContain('= "$COMMIT_ID" ||');
    });

    it("MSC-8: checks the freeze flag before it installs anything, and fails closed", () => {
        const phases = (buildSpec() as { phases: Record<string, { commands: string[] }> }).phases;
        const all = [
            ...(phases.install?.commands ?? []),
            ...(phases.pre_build?.commands ?? []),
            ...(phases.build?.commands ?? []),
        ];
        const at = (needle: string): number => all.findIndex((c) => c.includes(needle));
        expect(at(FREEZE_PARAMETER)).toBe(0);
        expect(all[0]).toContain("PIPELINE FROZEN");
        expect(all[1]).toContain("ParameterNotFound"); // anything but "does not exist" counts as frozen
        expect(at("mise.run")).toBeGreaterThan(at("ParameterNotFound"));
        // The history comes after the flag and before anything is installed: the rollback's worktree needs it.
        expect(at("git clone")).toBeGreaterThan(at("ParameterNotFound"));
        expect(at("git clone")).toBeLessThan(at("mise.run"));
        expect(at("mise install")).toBeGreaterThan(at("mise.run"));
    });

    it("MSC-8: names one flag in deploy.toml, and the runner may read and set it but not delete it", () => {
        expect(config.raw.freeze.parameter).toBe(FREEZE_PARAMETER);
        const flag = roleStatements(template, ROLE_NAMES.runner).find((s) => s.Sid === "FreezeFlag");
        expect(flag?.Action).toEqual(["ssm:GetParameter", "ssm:PutParameter"]);
        expect(JSON.stringify(flag?.Resource)).toContain(`parameter${FREEZE_PARAMETER}`);
        expect(actionsOf(roleStatements(template, ROLE_NAMES.runner))).not.toContain("ssm:DeleteParameter");
    });

    it("MSC-8: keeps the last good commit in the ledger, which the runner reads and writes but never deletes from", () => {
        expect(config.raw.ledger.table).toBe(LEDGER_TABLE_NAME);
        const ledger = roleStatements(template, ROLE_NAMES.runner).find((s) => s.Sid === "Ledger");
        expect(ledger?.Action).toEqual(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:Scan"]);
    });

    it("MSC-8: tells the topic of a failure, and rolls back with the deploy role through the bootstrap roles", () => {
        expect(config.raw.notify.topic).toBe(NOTIFY_TOPIC_NAME);
        expect(config.raw.target.kind).toBe("cdk");
        expect(config.raw.hints.unfreeze).toBe("./scripts/pipeline.sh unfreeze");
        const notify = roleStatements(template, ROLE_NAMES.runner).find((s) => s.Sid === "Notify");
        expect([notify?.Action].flat()).toEqual(["sns:Publish"]);
        const bootstrap = roleStatements(template, ROLE_NAMES.deploy).find((s) => s.Sid === "CdkBootstrapRoles");
        expect(JSON.stringify(bootstrap?.Resource)).toContain("cdk-hnb659fds-deploy-role");
    });
});

describe("the roles", () => {
    const { template } = synthPipeline();

    it("are the runner (the build's role) and the work roles it assumes, each trusted by the runner only", () => {
        template.hasResourceProperties("AWS::IAM::Role", {
            RoleName: ROLE_NAMES.runner,
            AssumeRolePolicyDocument: {
                Statement: [Match.objectLike({ Principal: { Service: "codebuild.amazonaws.com" } })],
            },
        });
        for (const name of [ROLE_NAMES.deploy, ROLE_NAMES.smoke]) {
            template.hasResourceProperties("AWS::IAM::Role", {
                RoleName: name,
                MaxSessionDuration: 3600,
                AssumeRolePolicyDocument: {
                    Statement: [
                        Match.objectLike({
                            Principal: { AWS: `arn:aws:iam::${FAKE_ACCOUNT}:role/${ROLE_NAMES.runner}` },
                        }),
                    ],
                },
            });
        }
    });

    it("the runner deploys nothing, clears no flag, deletes no ledger item and reads no data", () => {
        const actions = actionsOf(roleStatements(template, ROLE_NAMES.runner));
        for (const forbidden of [
            "ssm:DeleteParameter",
            "dynamodb:DeleteItem",
            "dynamodb:UpdateItem",
            "cloudformation:UpdateStack",
            "iam:PassRole",
        ])
            expect(actions).not.toContain(forbidden);
        // CodePipeline's own grant to the build role for the artifact bucket is attached by CDK.
        expect(actions.filter((a) => /^(cloudformation|lambda|autoscaling|ec2):/.test(a))).toEqual([]);
    });

    it("the runner may assume the deploy, smoke and task roles and no other", () => {
        const assume = roleStatements(template, ROLE_NAMES.runner).find((s) => s.Sid === "AssumeTheWorkRoles");
        expect(JSON.stringify(assume?.Resource)).toContain(`role/${TASK_ROLE_PREFIX}*`);
        expect(JSON.stringify(assume?.Resource)).not.toContain("cdk-hnb659fds");
    });

    it("MSC-14: no role reads the Crew API key's value; the runner reads the GitHub token's and nothing else's", () => {
        const secretReads: Array<{ role: string; resource: string }> = [];
        for (const role of Object.values(ROLE_NAMES)) {
            for (const s of roleStatements(template, role)) {
                if ([s.Action].flat().some((a) => /^secretsmanager:(GetSecretValue|BatchGetSecretValue)$/.test(a))) {
                    secretReads.push({ role, resource: JSON.stringify(s.Resource) });
                }
            }
        }
        expect(secretReads).toHaveLength(1);
        expect(secretReads[0]?.role).toBe(ROLE_NAMES.runner);
        expect(secretReads[0]?.resource).toContain(GITHUB_TOKEN_SECRET);
        expect(secretReads[0]?.resource).not.toContain(SECRET_NAME);
    });

    it("the deploy role reaches CloudFormation only through the CDK bootstrap roles of this Region", () => {
        const statements = roleStatements(template, ROLE_NAMES.deploy);
        expect(actionsOf(statements).filter((a) => a.startsWith("cloudformation:"))).toEqual([]);
        const bootstrap = JSON.stringify(statements.find((s) => s.Sid === "CdkBootstrapRoles")?.Resource);
        for (const kind of ["deploy", "file-publishing", "image-publishing", "lookup"]) {
            expect(bootstrap).toContain(`cdk-hnb659fds-${kind}-role`);
        }
        expect(bootstrap).toContain(REGION);
    });

    it("the deploy role's preflight reads are the secret's name only and the image", () => {
        const statements = roleStatements(template, ROLE_NAMES.deploy);
        expect(actionsOf(statements).filter((a) => !a.startsWith("sts:"))).toEqual([
            "secretsmanager:DescribeSecret",
            "ec2:DescribeImages",
        ]);
        const secret = statements.find((s) => s.Sid === "PreflightSecret");
        expect(JSON.stringify(secret?.Resource)).toBe(
            JSON.stringify(`arn:aws:secretsmanager:${REGION}:${FAKE_ACCOUNT}:secret:${SECRET_NAME}-??????`),
        );
    });

    it("MSC-9: the smoke role reads the stack, the group, instance status and metrics, and nothing on the instance", () => {
        const statements = roleStatements(template, ROLE_NAMES.smoke);
        expect(actionsOf(statements).sort()).toEqual([
            "autoscaling:DescribeAutoScalingGroups",
            "cloudformation:DescribeStacks",
            "cloudwatch:GetMetricStatistics",
            "ec2:DescribeInstanceStatus",
        ]);
        for (const a of actionsOf(statements)) {
            expect(a, a).not.toMatch(/^(ssm|ec2messages|ssmmessages|secretsmanager|logs|kms|s3|dynamodb):/);
        }
    });

    it("has no task role yet: tasks/ and the mechanism stay", () => {
        template.resourcePropertiesCountIs(
            "AWS::IAM::Role",
            { RoleName: Match.stringLikeRegexp(`^${TASK_ROLE_PREFIX}`) },
            0,
        );
    });
});

describe("MSC-6: the project's build covers the pipeline app, and the check step runs it", () => {
    type Step = { spawn?: string; exec?: string };
    const tasks = JSON.parse(readFileSync(join(ROOT, ".projen/tasks.json"), "utf8")).tasks as Record<
        string,
        { steps?: Step[] }
    >;
    const stepsOf = (name: string): string[] => (tasks[name]?.steps ?? []).map((s) => s.spawn ?? s.exec ?? "");

    it("MSC-6: `projen build` type-checks the pipeline app and synthesizes it, so CI covers them", () => {
        expect(stepsOf("build")).toEqual(expect.arrayContaining(["compile", "post-compile", "test"]));
        expect(stepsOf("compile")).toContain("pipeline:typecheck");
        expect(stepsOf("post-compile")).toContain("pipeline:synth");
        expect(stepsOf("pipeline:typecheck")).toEqual(["tsc --noEmit -p pipeline/tsconfig.json"]);
        expect(stepsOf("pipeline:synth")).toEqual(["cdk synth --quiet"]);
    });

    it("MSC-6: the check step is the build and its tests without what writes files or installs Homebrew", () => {
        const check = stepsOf("check");
        expect(check.slice(0, 3)).toEqual(["pre-compile", "compile", "post-compile"]);
        expect(check).toContain("vitest run");
        expect(check).toContain("biome check --no-errors-on-unmatched");
        // Nothing that rewrites the project, installs Homebrew, or lets Biome or Vitest write.
        for (const step of check) expect(step).not.toMatch(/--write|install:homebrew|^default$|--update|projen build/);
        // A snapshot Vitest had to write fails the check.
        expect(check.some((s) => s.includes("git status --porcelain -- test/__snapshots__"))).toBe(true);
    });

    it("MSC-6: the pipeline's build spec runs that task, `pnpm check`, before `deploy run`", () => {
        const checkScript = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.check;
        expect(checkScript).toBe("projen check");
    });
});
