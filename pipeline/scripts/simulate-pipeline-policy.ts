#!/usr/bin/env node
/**
 * Evaluates the roles of the deploy pipeline (src/pipeline-stack.ts) with IAM's own policy evaluation
 * engine (`iam simulate-custom-policy`), on the policies as synthesized, before the bootstrap:
 *
 *   pnpm exec projen pipeline:synth
 *   node pipeline/scripts/simulate-pipeline-policy.ts [path/to/MySharedKiroCrewPipelineStack.template.json]
 *   node pipeline/scripts/simulate-pipeline-policy.ts --deployed   # the roles as deployed (simulate-principal-policy)
 *
 * `./scripts/pipeline.sh simulate [--deployed]` does both steps. Read-only: the simulate calls evaluate a
 * policy and change nothing. Needs the AWS CLI and credentials that may call iam:SimulateCustomPolicy (and
 * iam:SimulatePrincipalPolicy and iam:GetRole with --deployed). Copied from kiro-remote's, which was ported
 * from longplay's simulate-deploy-pipeline-policy.ts.
 *
 * Two kinds of decision, with a REFUSAL next to every grant:
 *  - what each role may do (its identity policy): the runner, the deploy role and the smoke role (nothing on
 *    the instance, MSC-9), and each task role;
 *  - who may become each role (its trust policy): the runner and no one else. The simulator does not
 *    evaluate trust policies (longplay found it answers implicitDeny for a named role too), so trust
 *    is decided by `trustAllows`, which handles exactly the two shapes the stack emits.
 * What it cannot prove: that the CDK bootstrap roles accept the deploy role (they trust the account),
 * or that CodeBuild's role session satisfies a trust that names the runner (the first run shows both).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { CREW_CONSTRUCT_ID } from "../../src/main.ts";
import {
    FREEZE_PARAMETER,
    GITHUB_TOKEN_SECRET,
    LEDGER_TABLE_NAME,
    NOTIFY_TOPIC_NAME,
    PIPELINE_STACK_NAME,
    REGION,
    ROLE_NAMES,
    SECRET_NAME,
    SERVICE_STACK_NAME,
    SETTINGS_PREFIX,
    TASK_ROLE_PREFIX,
} from "../src/names.ts";
import { TASK_ROLES } from "../src/task-roles.ts";

/** An account id that is not one, built so that no 12-digit number is written to a tracked file (MSC-5). `--deployed` swaps in the real one. */
const ACCOUNT = "1".repeat(12);
const arn = (service: string, rest: string, region: string = REGION): string =>
    `arn:aws:${service}:${region}:${ACCOUNT}:${rest}`;
const role = (name: string): string => `arn:aws:iam::${ACCOUNT}:role/${name}`;

const LEDGER = arn("dynamodb", `table/${LEDGER_TABLE_NAME}`);
const TOPIC = arn("sns", NOTIFY_TOPIC_NAME);
const OTHER_TOPIC = arn("sns", "somebody-elses-topic");
const FREEZE = arn("ssm", `parameter${FREEZE_PARAMETER}`);
const SETTING = arn("ssm", `parameter${SETTINGS_PREFIX}CREW_API_KEY_SECRET_ARN`);
const SETTINGS_PATH = arn("ssm", `parameter${SETTINGS_PREFIX.replace(/\/$/, "")}`);
const OTHER_PARAMETER = arn("ssm", "parameter/kiro-remote/deployment/frozen");
/** The construct's bootstrap-status parameter, which the instance writes: nothing the smoke role reads. */
const BOOTSTRAP_STATUS = arn("ssm", `parameter/${SERVICE_STACK_NAME}/${CREW_CONSTRUCT_ID}/bootstrap-status`);
const CDK = (kind: string, region: string = REGION): string => role(`cdk-hnb659fds-${kind}-role-${ACCOUNT}-${region}`);
const CREW_KEY = arn("secretsmanager", `secret:${SECRET_NAME}-AbC123`);
const OTHER_CREW_KEY = arn("secretsmanager", "secret:my-shared-kiro-crew/another-secret-AbC123");
const GITHUB_TOKEN = arn("secretsmanager", `secret:${GITHUB_TOKEN_SECRET}-AbC123`);
const OTHER_SECRET = arn("secretsmanager", "secret:somebody-elses/token-AbC123");
const SERVICE_STACK = arn("cloudformation", `stack/${SERVICE_STACK_NAME}/0f1e2d3c-0000-0000-0000-00000000000a`);
const OTHER_STACK = arn("cloudformation", "stack/some-other-stack/0f1e2d3c-0000-0000-0000-00000000000a");
const GROUP = arn(
    "autoscaling",
    `autoScalingGroup:0f1e2d3c-0000-0000-0000-00000000000a:autoScalingGroupName/${SERVICE_STACK_NAME}-${CREW_CONSTRUCT_ID}GroupASG4B3FA415-AbCdEf`,
);
const INSTANCE = arn("ec2", "instance/i-0123456789abcdef0");
const IMAGE = arn("ec2", "image/ami-0123456789abcdef0");
const SSM_DOCUMENT = `arn:aws:ssm:${REGION}::document/AWS-RunShellScript`;
const LOG_GROUP = arn("logs", `log-group:${SERVICE_STACK_NAME}-${CREW_CONSTRUCT_ID}LogGroup3F3A26EE-AbCdEf:*`);
const KEY = arn("kms", "key/ebecd41c-f527-4a30-bc95-1860d17923a6");
const BUCKET = "arn:aws:s3:::cdk-hnb659fds-assets-example";

export interface RoleCase {
    readonly role: string;
    readonly action: string;
    readonly resource: string;
    readonly expected: "allowed" | "implicitDeny";
    readonly why: string;
}
const allow = (r: string, action: string, resource: string, why: string): RoleCase => ({
    role: r,
    action,
    resource,
    expected: "allowed",
    why,
});
const deny = (r: string, action: string, resource: string, why: string): RoleCase => ({
    role: r,
    action,
    resource,
    expected: "implicitDeny",
    why,
});

const RUNNER = ROLE_NAMES.runner;
const RUNNER_CASES: RoleCase[] = [
    allow(RUNNER, "ssm:GetParametersByPath", SETTINGS_PATH, "read the settings"),
    allow(RUNNER, "ssm:GetParameter", SETTING, "read one setting"),
    deny(RUNNER, "ssm:PutParameter", SETTING, "settings come from a person, never from the build"),
    deny(RUNNER, "ssm:DeleteParameter", SETTING, "same"),
    allow(RUNNER, "ssm:GetParameter", FREEZE, "read the freeze flag"),
    allow(RUNNER, "ssm:PutParameter", FREEZE, "set the freeze flag"),
    deny(RUNNER, "ssm:DeleteParameter", FREEZE, "only a person clears the flag"),
    deny(RUNNER, "ssm:GetParameter", OTHER_PARAMETER, "no other parameter"),
    deny(RUNNER, "ssm:GetParameter", BOOTSTRAP_STATUS, "nothing of the crew's"),
    ...["GetItem", "PutItem", "Query", "Scan"].map((a) => allow(RUNNER, `dynamodb:${a}`, LEDGER, "the ledger")),
    ...["DeleteItem", "UpdateItem", "DeleteTable", "BatchWriteItem"].map((a) =>
        deny(
            RUNNER,
            `dynamodb:${a}`,
            LEDGER,
            "a ledger entry is removed by a person (deploy forget), never by the build",
        ),
    ),
    allow(RUNNER, "sns:Publish", TOPIC, "tell the pipeline's topic"),
    deny(RUNNER, "sns:Publish", OTHER_TOPIC, "no other topic"),
    deny(RUNNER, "sns:DeleteTopic", TOPIC, "publish only"),
    allow(RUNNER, "secretsmanager:GetSecretValue", GITHUB_TOKEN, "the token that records GitHub deployments"),
    deny(RUNNER, "secretsmanager:GetSecretValue", CREW_KEY, "never the Crew API key (MSC-14)"),
    deny(RUNNER, "secretsmanager:DescribeSecret", CREW_KEY, "the deploy role describes it, not the build"),
    deny(RUNNER, "secretsmanager:PutSecretValue", GITHUB_TOKEN, "it reads the token and changes nothing"),
    allow(RUNNER, "sts:AssumeRole", role(ROLE_NAMES.deploy), "the deploy role"),
    allow(RUNNER, "sts:AssumeRole", role(ROLE_NAMES.smoke), "the smoke role"),
    ...TASK_ROLES.map((r) => allow(RUNNER, "sts:AssumeRole", role(r.name), `the task role ${r.name}`)),
    allow(RUNNER, "sts:AssumeRole", role(`${TASK_ROLE_PREFIX}a-task-added-later`), `any ${TASK_ROLE_PREFIX}* role`),
    deny(RUNNER, "sts:AssumeRole", CDK("deploy"), "the CDK bootstrap roles are the deploy role's, not the build's"),
    deny(RUNNER, "sts:AssumeRole", CDK("file-publishing"), "same"),
    deny(RUNNER, "sts:AssumeRole", role("OrganizationAccountAccessRole"), "an administrator role"),
    deny(RUNNER, "sts:AssumeRole", role(RUNNER), "itself"),
    deny(
        RUNNER,
        "sts:AssumeRole",
        role("my-shared-kiro-crew-deployment-taskx"),
        "a name that only starts like a task role",
    ),
    deny(RUNNER, "cloudformation:UpdateStack", SERVICE_STACK, "it deploys nothing"),
    deny(RUNNER, "cloudformation:DescribeStacks", SERVICE_STACK, "it reads nothing of the crew"),
    deny(RUNNER, "autoscaling:DescribeAutoScalingGroups", "*", "it reads nothing of the crew"),
    deny(RUNNER, "ec2:DescribeImages", "*", "the deploy role reads the image"),
    deny(RUNNER, "s3:GetObject", `${BUCKET}/assets/x`, "it reads no data"),
    deny(RUNNER, "iam:PassRole", role("anything"), "it passes no role"),
];

const DEPLOY = ROLE_NAMES.deploy;
const DEPLOY_CASES: RoleCase[] = [
    ...["deploy", "file-publishing", "image-publishing", "lookup"].map((k) =>
        allow(DEPLOY, "sts:AssumeRole", CDK(k), `the CDK ${k} role`),
    ),
    deny(DEPLOY, "sts:AssumeRole", CDK("deploy", "us-east-1"), "the bootstrap roles of another region"),
    deny(DEPLOY, "sts:AssumeRole", role("OrganizationAccountAccessRole"), "an administrator role"),
    deny(DEPLOY, "sts:AssumeRole", role(ROLE_NAMES.smoke), "another pipeline role"),
    deny(DEPLOY, "sts:AssumeRole", role(`${TASK_ROLE_PREFIX}x`), "a task role"),
    allow(
        DEPLOY,
        "secretsmanager:DescribeSecret",
        CREW_KEY,
        "preflight: the Crew API key's secret exists and has a current version",
    ),
    deny(
        DEPLOY,
        "secretsmanager:DescribeSecret",
        OTHER_CREW_KEY,
        "only that secret's name, not the repository's other secrets",
    ),
    deny(DEPLOY, "secretsmanager:DescribeSecret", OTHER_SECRET, "no one else's secret"),
    deny(DEPLOY, "secretsmanager:GetSecretValue", CREW_KEY, "never a value (MSC-14)"),
    allow(
        DEPLOY,
        "ec2:DescribeImages",
        "*",
        "preflight: the image is arm64 with TpmSupport and UEFI (it has no resource-level permission)",
    ),
    deny(DEPLOY, "ec2:DeregisterImage", IMAGE, "it only reads the image: scripts/tpm-image.sh is a person's"),
    deny(DEPLOY, "ec2:RunInstances", INSTANCE, "instances come from the group, deployed through the bootstrap roles"),
    deny(
        DEPLOY,
        "cloudformation:DescribeStacks",
        SERVICE_STACK,
        "there is no stack preflight: the first run creates the stack",
    ),
    deny(
        DEPLOY,
        "cloudformation:DeleteStack",
        SERVICE_STACK,
        "it goes through the bootstrap roles; the role itself cannot delete",
    ),
    deny(DEPLOY, "cloudformation:UpdateStack", SERVICE_STACK, "same"),
    deny(DEPLOY, "iam:CreateRole", role("anything"), "no IAM of its own"),
    deny(DEPLOY, "dynamodb:PutItem", LEDGER, "it cannot write the ledger"),
    deny(DEPLOY, "ssm:PutParameter", FREEZE, "it cannot set the flag"),
    deny(DEPLOY, "ssm:DeleteParameter", FREEZE, "or clear it"),
    deny(DEPLOY, "ssm:StartSession", INSTANCE, "no shell on the instance"),
];

const SMOKE = ROLE_NAMES.smoke;
const SMOKE_CASES: RoleCase[] = [
    allow(SMOKE, "cloudformation:DescribeStacks", SERVICE_STACK, "the stack's outputs and status: the group's name"),
    deny(SMOKE, "cloudformation:DescribeStacks", OTHER_STACK, "no other stack"),
    deny(SMOKE, "cloudformation:UpdateStack", SERVICE_STACK, "reads only"),
    allow(SMOKE, "autoscaling:DescribeAutoScalingGroups", "*", "the group's instances and their state"),
    deny(SMOKE, "autoscaling:SetDesiredCapacity", GROUP, "it cannot resize the group"),
    deny(SMOKE, "autoscaling:UpdateAutoScalingGroup", GROUP, "or change it"),
    deny(SMOKE, "autoscaling:TerminateInstanceInAutoScalingGroup", INSTANCE, "or end an instance"),
    allow(SMOKE, "ec2:DescribeInstanceStatus", "*", "the instance's system and instance status"),
    deny(SMOKE, "ec2:DescribeInstances", "*", "nothing more about the instance than its status"),
    deny(SMOKE, "ec2:GetConsoleOutput", INSTANCE, "not its console"),
    deny(SMOKE, "ec2:TerminateInstances", INSTANCE, "reads only"),
    allow(SMOKE, "cloudwatch:GetMetricStatistics", "*", "the Connected metric, as numbers"),
    deny(SMOKE, "cloudwatch:PutMetricData", "*", "it writes no metric"),
    deny(SMOKE, "cloudwatch:GetMetricData", "*", "only the one read the Connected check makes"),
    deny(SMOKE, "cloudwatch:DescribeAlarms", "*", "the alarms are the topic's business, not a check's"),
    // MSC-9: the smoke role is refused reading the instance, the secret's value and the crew's logs.
    deny(SMOKE, "ssm:StartSession", INSTANCE, "MSC-9: no Session Manager shell on the instance"),
    deny(SMOKE, "ssm:StartSession", SSM_DOCUMENT, "MSC-9: nor through a document"),
    deny(SMOKE, "ssm:SendCommand", INSTANCE, "MSC-9: no Run Command on the instance"),
    deny(SMOKE, "ssm:SendCommand", SSM_DOCUMENT, "MSC-9: nor with a document"),
    deny(SMOKE, "ssm:GetParameter", BOOTSTRAP_STATUS, "the instance's own status parameter is a person's to read"),
    deny(SMOKE, "secretsmanager:GetSecretValue", CREW_KEY, "MSC-9: never the Crew API key's value"),
    deny(
        SMOKE,
        "secretsmanager:DescribeSecret",
        CREW_KEY,
        "the deploy role's preflight reads the versions, not a check",
    ),
    deny(SMOKE, "logs:GetLogEvents", LOG_GROUP, "MSC-9: the crew's logs hold its conversations"),
    deny(SMOKE, "logs:FilterLogEvents", LOG_GROUP, "MSC-9: same"),
    deny(SMOKE, "logs:StartQuery", LOG_GROUP, "same"),
    deny(SMOKE, "kms:Decrypt", KEY, "no key use"),
    deny(SMOKE, "s3:GetObject", `${BUCKET}/assets/x`, "no object"),
    deny(SMOKE, "ssm:GetParameter", FREEZE, "the flag is the runner's"),
    deny(SMOKE, "dynamodb:Query", LEDGER, "nor the ledger: the runner keeps it"),
];

export const CASES: readonly RoleCase[] = [...RUNNER_CASES, ...DEPLOY_CASES, ...SMOKE_CASES];
export const ROLE_ORDER: readonly string[] = [RUNNER, DEPLOY, SMOKE, ...TASK_ROLES.map((r) => r.name)];

// ---- Trust ----------------------------------------------------------------------------------

export interface TrustDocument {
    readonly Statement: ReadonlyArray<{
        Effect: string;
        Action: string | string[];
        Principal: { AWS?: string | string[]; Service?: string | string[] };
        Condition?: unknown;
    }>;
}
export interface Caller {
    readonly kind: "role" | "service" | "root";
    readonly arn?: string;
    readonly service?: string;
}

/** Whether a trust policy of the two shapes the stack emits lets the caller assume the role. Anything else is a refusal. */
export function trustAllows(doc: TrustDocument, caller: Caller): boolean {
    return doc.Statement.some((s) => {
        if (s.Effect !== "Allow" || s.Condition !== undefined) return false;
        if (![s.Action].flat().includes("sts:AssumeRole")) return false;
        if (caller.kind === "service") return [s.Principal.Service ?? []].flat().includes(caller.service ?? "?");
        const aws = [s.Principal.AWS ?? []].flat();
        return caller.arn !== undefined && aws.includes(caller.arn);
    });
}

export interface TrustCase {
    readonly role: string;
    readonly caller: Caller;
    readonly expected: boolean;
    readonly why: string;
}

const RUNNER_CALLER: Caller = { kind: "role", arn: role(RUNNER) };
export const TRUST_CASES: readonly TrustCase[] = [
    {
        role: RUNNER,
        caller: { kind: "service", service: "codebuild.amazonaws.com" },
        expected: true,
        why: "the build service",
    },
    {
        role: RUNNER,
        caller: { kind: "service", service: "lambda.amazonaws.com" },
        expected: false,
        why: "no other service",
    },
    {
        role: RUNNER,
        caller: { kind: "role", arn: role("an-agents-read-only-role") },
        expected: false,
        why: "the agent's read-only role",
    },
    {
        role: RUNNER,
        caller: { kind: "root", arn: `arn:aws:iam::${ACCOUNT}:root` },
        expected: false,
        why: "the account is not trusted",
    },
    ...ROLE_ORDER.filter((r) => r !== RUNNER).flatMap((r): TrustCase[] => [
        { role: r, caller: RUNNER_CALLER, expected: true, why: "the runner" },
        {
            role: r,
            caller: { kind: "service", service: "codebuild.amazonaws.com" },
            expected: false,
            why: "the build service itself (it is the runner that assumes)",
        },
        {
            role: r,
            caller: { kind: "role", arn: role(`${SERVICE_STACK_NAME}-CrewInstanceRole-AbC`) },
            expected: false,
            why: "the instance's own role",
        },
        {
            role: r,
            caller: { kind: "role", arn: role("an-agents-read-only-role") },
            expected: false,
            why: "the agent's read-only role",
        },
        {
            role: r,
            caller: { kind: "role", arn: role(ROLE_NAMES.deploy) },
            expected: false,
            why: "another pipeline role",
        },
        {
            role: r,
            caller: { kind: "role", arn: role(`cdk-hnb659fds-deploy-role-${ACCOUNT}-${REGION}`) },
            expected: false,
            why: "a CDK bootstrap role",
        },
        {
            role: r,
            caller: { kind: "role", arn: `arn:aws:iam::${"9".repeat(12)}:role/${RUNNER}` },
            expected: false,
            why: "a role of the same name in another account",
        },
        {
            role: r,
            caller: { kind: "root", arn: `arn:aws:iam::${ACCOUNT}:root` },
            expected: false,
            why: "the account root: no one else in the account",
        },
    ]),
];

// ---- Reading the template ---------------------------------------------------------------------

type Statement = {
    Effect: string;
    Action: string | string[];
    Resource: unknown;
    Condition?: unknown;
    Sid?: string;
};
// biome-ignore lint/suspicious/noExplicitAny: CloudFormation properties
type Resources = Record<string, { Type: string; Properties: Record<string, any> }>;
export type Template = { Resources: Resources };

function resolver(template: Template): (value: unknown) => unknown {
    const pseudo: Record<string, string> = {
        "AWS::Partition": "aws",
        "AWS::Region": REGION,
        "AWS::AccountId": ACCOUNT,
        "AWS::URLSuffix": "amazonaws.com",
    };
    const arnOf = (logicalId: string): string => {
        const r = template.Resources[logicalId];
        switch (r?.Type) {
            case "AWS::DynamoDB::Table":
                return arn("dynamodb", `table/${String(r.Properties.TableName)}`);
            case "AWS::SNS::Topic":
                return arn("sns", String(r.Properties.TopicName));
            case "AWS::Logs::LogGroup":
                return arn("logs", `log-group:${String(r.Properties.LogGroupName)}`);
            default:
                // What CDK adds on its own (the artifact bucket, its key, the build project): nothing a case asks about.
                return arn("example", `${String(r?.Type)}/${logicalId}`);
        }
    };
    const resolve = (value: unknown): unknown => {
        if (typeof value !== "object" || value === null) return value;
        if (Array.isArray(value)) return value.map(resolve);
        const o = value as Record<string, unknown>;
        if ("Fn::GetAtt" in o) return arnOf((o["Fn::GetAtt"] as string[])[0] as string);
        if ("Ref" in o && typeof o.Ref === "string") return o.Ref in pseudo ? pseudo[o.Ref] : arnOf(o.Ref);
        if ("Fn::Join" in o) {
            const [sep, parts] = o["Fn::Join"] as [string, unknown[]];
            return (parts.map(resolve) as string[]).join(sep);
        }
        return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolve(v)]));
    };
    return (v) => JSON.parse(JSON.stringify(resolve(v)).replace(/(?<!\d)\d{12}(?!\d)/g, ACCOUNT)) as unknown;
}

function findRole(template: Template, roleName: string): [string, Resources[string]] {
    const found = Object.entries(template.Resources).find(
        ([, r]) => r.Type === "AWS::IAM::Role" && r.Properties.RoleName === roleName,
    );
    if (!found) throw new Error(`no role ${roleName} in the template`);
    return found;
}

/** The statements of a role: its inline policy and every policy attached to it, with the tokens replaced by example values. */
export function pipelineRoleStatements(template: Template, roleName: string): Statement[] {
    const [id, r] = findRole(template, roleName);
    const resolve = resolver(template);
    const inline = (r.Properties.Policies ?? []).flatMap(
        (p: { PolicyDocument: { Statement: unknown[] } }) => p.PolicyDocument.Statement,
    );
    const attached = Object.values(template.Resources)
        .filter(
            (x) =>
                x.Type === "AWS::IAM::Policy" &&
                (x.Properties.Roles as Array<{ Ref: string }>).some((ref) => ref.Ref === id),
        )
        .flatMap((x) => (x.Properties.PolicyDocument as { Statement: unknown[] }).Statement);
    return resolve([...inline, ...attached]) as Statement[];
}

export function pipelineRoleTrust(template: Template, roleName: string): TrustDocument {
    return resolver(template)(findRole(template, roleName)[1].Properties.AssumeRolePolicyDocument) as TrustDocument;
}

interface Evaluation {
    EvaluationResults: { EvalActionName: string; EvalResourceName: string; EvalDecision: string }[];
}
function simulate(args: string[]): Evaluation {
    return JSON.parse(
        execFileSync("aws", ["iam", ...args, "--output", "json"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }),
    ) as Evaluation;
}

function main(): void {
    const deployed = process.argv.includes("--deployed");
    const file =
        process.argv.slice(2).find((a) => !a.startsWith("--")) ??
        path.join(import.meta.dirname, "..", "cdk.out.pipeline", `${PIPELINE_STACK_NAME}.template.json`);
    const account = (
        JSON.parse(execFileSync("aws", ["sts", "get-caller-identity", "--output", "json"], { encoding: "utf8" })) as {
            Account: string;
        }
    ).Account;
    const template = deployed ? undefined : (JSON.parse(fs.readFileSync(file, "utf8")) as Template);
    let wrong = 0;
    for (const name of ROLE_ORDER) {
        const cases = CASES.filter((c) => c.role === name);
        const policy = template
            ? JSON.stringify({ Version: "2012-10-17", Statement: pipelineRoleStatements(template, name) })
            : undefined;
        console.log(
            `\n${name}: ${cases.filter((c) => c.expected === "allowed").length} grants, ${cases.filter((c) => c.expected !== "allowed").length} refusals`,
        );
        for (const c of cases) {
            const resource = deployed ? c.resource.replaceAll(ACCOUNT, account) : c.resource;
            const base = deployed
                ? ["simulate-principal-policy", "--policy-source-arn", `arn:aws:iam::${account}:role/${name}`]
                : ["simulate-custom-policy", "--policy-input-list", policy as string];
            const result = simulate([...base, "--action-names", c.action, "--resource-arns", resource])
                .EvaluationResults[0];
            const got = result?.EvalDecision ?? "no result";
            const ok = got === c.expected;
            if (!ok) wrong++;
            console.log(
                `${ok ? "ok      " : "MISMATCH"} ${got === "allowed" ? "allowed " : "refused "} ${c.action.padEnd(50)} ${resource.split(":").slice(5).join(":").slice(0, 48).padEnd(48)} ${c.why}`,
            );
        }
    }
    console.log("\ntrust:");
    for (const name of ROLE_ORDER) {
        let doc: TrustDocument;
        if (template) doc = pipelineRoleTrust(template, name);
        else {
            doc = (
                JSON.parse(
                    execFileSync("aws", ["iam", "get-role", "--role-name", name, "--output", "json"], {
                        encoding: "utf8",
                    }),
                ) as { Role: { AssumeRolePolicyDocument: TrustDocument } }
            ).Role.AssumeRolePolicyDocument;
            doc = JSON.parse(JSON.stringify(doc).replaceAll(account, ACCOUNT)) as TrustDocument;
        }
        const cases = TRUST_CASES.filter((c) => c.role === name);
        const bad = cases.filter((c) => trustAllows(doc, c.caller) !== c.expected);
        wrong += bad.length;
        console.log(
            `${bad.length === 0 ? "ok      " : "MISMATCH"} ${name}: ${cases.filter((c) => c.expected).length} caller(s) trusted, ${cases.filter((c) => !c.expected).length} refused${bad.map((c) => `\n          wrong for ${c.caller.arn ?? c.caller.service}: ${c.why}`).join("")}`,
        );
    }
    console.log(
        wrong === 0
            ? `\nOK: ${CASES.length} policy decisions and ${TRUST_CASES.length} trust decisions match`
            : `\n${wrong} MISMATCH(ES)`,
    );
    process.exit(wrong === 0 ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
