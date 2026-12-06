import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Peer, Port, SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import { expect, test } from "vitest";
import {
    ARCHITECTURE,
    AVAILABILITY_ZONE,
    INSTANCE_TYPE,
    KIRO_CLI_SHA256,
    KIRO_CLI_VERSION,
    KIRO_CREW_VERSION,
    KIRO_REGION,
    MACHINE_IMAGE_ID,
    REGION,
    SETTINGS,
    STACK_NAME,
} from "../src/main.ts";
import { FAKE_ACCOUNT, FAKE_SECRET_ARN, FIXED_SETTINGS, snapshotOf, synth } from "./template.ts";
import { findTwelveDigitNumbers, trackedFiles } from "./twelve-digits.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The stack's resources as plain objects, by type. */
const ofType = (template: Template, type: string) => Object.values(template.findResources(type));

/** The launch template's user data, which carries the construct's settings, as one string with its references left out. */
function userData(template: Template): string {
    const [launchTemplate] = ofType(template, "AWS::EC2::LaunchTemplate");
    const parts: unknown[] = launchTemplate.Properties.LaunchTemplateData.UserData["Fn::Base64"]["Fn::Join"][1];
    return parts.filter((part): part is string => typeof part === "string").join("");
}

/** The security groups' and the template's inbound rules: what MSC-12 forbids. */
function inboundRules(template: Template): string[] {
    const found: string[] = [];
    for (const [id, resource] of Object.entries(template.findResources("AWS::EC2::SecurityGroup"))) {
        if (resource.Properties?.SecurityGroupIngress !== undefined) found.push(`${id} has SecurityGroupIngress`);
    }
    for (const id of Object.keys(template.findResources("AWS::EC2::SecurityGroupIngress"))) {
        found.push(`${id} is a SecurityGroupIngress`);
    }
    return found;
}

test("MSC-1: the stack deploys SharedKiroCrewHost into eu-west-1, in the one Availability Zone its constant names", () => {
    const { stack, template } = synth();
    expect(STACK_NAME).toBe("MySharedKiroCrew");
    expect(stack.stackName).toBe("MySharedKiroCrew");
    expect(stack.region).toBe("eu-west-1");
    expect(REGION).toBe("eu-west-1");
    expect(AVAILABILITY_ZONE).toBe("eu-west-1c");

    // The construct's group, with its subnet, volume and outputs.
    template.resourceCountIs("AWS::AutoScaling::AutoScalingGroup", 1);
    template.hasResourceProperties("AWS::AutoScaling::AutoScalingGroup", { MinSize: "1", MaxSize: "1" });
    template.resourceCountIs("AWS::EC2::Subnet", 1);
    template.hasResourceProperties("AWS::EC2::Subnet", { AvailabilityZone: AVAILABILITY_ZONE });
    template.hasResourceProperties("AWS::EC2::Volume", { AvailabilityZone: AVAILABILITY_ZONE });
    for (const output of [
        "GroupName",
        "DataVolumeId",
        "LogGroupName",
        "BootstrapStatusParameterName",
        "SessionManagerCommand",
    ]) {
        expect(Object.keys(template.toJSON().Outputs).some((name) => name.startsWith(`Crew${output}`))).toBe(true);
    }
});

test("MSC-2: the Kiro Crew version is a constant in src/main.ts, and the instance installs that version", () => {
    expect(KIRO_CREW_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readFileSync(join(ROOT, "src/main.ts"), "utf8")).toMatch(
        /^export const KIRO_CREW_VERSION = "\d+\.\d+\.\d+";$/m,
    );
    const data = userData(synth().template);
    expect(data).toContain(`KIRO_CREW_VERSION='${KIRO_CREW_VERSION}'`);
    expect(data).toContain(`KIRO_CLI_VERSION='${KIRO_CLI_VERSION}'`);
    expect(data).toContain(`KIRO_CLI_SHA256='${KIRO_CLI_SHA256}'`);
    expect(KIRO_CLI_SHA256).toMatch(/^[0-9a-f]{64}$/);
});

test("MSC-3: the Kiro profile Region is a constant in src/main.ts, apart from the stack's Region", () => {
    expect(KIRO_REGION).toBe("us-east-1");
    expect(readFileSync(join(ROOT, "src/main.ts"), "utf8")).toMatch(
        /^export const KIRO_REGION = KiroRegion\.US_EAST_1;$/m,
    );
    const { stack, template } = synth();
    expect(userData(template)).toContain("KIRO_REGION='us-east-1'");
    expect(userData(template)).toContain("AWS_REGION='eu-west-1'");
    expect(stack.region).toBe("eu-west-1");
});

test("MSC-4: the stack reads the Crew API key secret's ARN from a setting, and refuses to synthesize without it", () => {
    const { template } = synth();
    // The setting reaches the instance's settings and the role's permission, as an exact ARN.
    expect(userData(template)).toContain(`API_KEY_SECRET_ARN='${FAKE_SECRET_ARN}'`);
    template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: {
            Statement: Match.arrayWith([
                Match.objectLike({
                    Action: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
                    Resource: FAKE_SECRET_ARN,
                }),
            ]),
        },
    });

    // Another setting gives another template: the ARN is not written into the stack.
    const other = FAKE_SECRET_ARN.replace("crew-api-key-AbCdEf", "other-key-ZyXwVu");
    expect(userData(synth({ [SETTINGS.crewApiKeySecretArn]: other }).template)).toContain(
        `API_KEY_SECRET_ARN='${other}'`,
    );
    expect(JSON.stringify(synth({ [SETTINGS.crewApiKeySecretArn]: other }).template.toJSON())).not.toContain(
        FAKE_SECRET_ARN,
    );

    // Without the setting, or with a malformed one, nothing synthesizes, and the error names the setting.
    expect(() => synth({})).toThrow(/CREW_API_KEY_SECRET_ARN/);
    expect(() => synth({ [SETTINGS.crewApiKeySecretArn]: "" })).toThrow(/CREW_API_KEY_SECRET_ARN.*not set/);
    for (const malformed of [
        "crew-api-key",
        FAKE_SECRET_ARN.replace(":secret:", ":parameter:"),
        FAKE_SECRET_ARN.replace("eu-west-1", "us-east-1"),
        FAKE_SECRET_ARN.replace(FAKE_ACCOUNT, "123"),
        FAKE_SECRET_ARN.replace("-AbCdEf", ""),
    ]) {
        expect(() => synth({ [SETTINGS.crewApiKeySecretArn]: malformed })).toThrow(/CREW_API_KEY_SECRET_ARN/);
    }
    expect(() => synth({ [SETTINGS.crewApiKeySecretArn]: 42 })).toThrow(/CREW_API_KEY_SECRET_ARN/);
});

test("MSC-5: a test fails when a tracked file contains a 12-digit number", () => {
    // The repository holds none.
    expect(findTwelveDigitNumbers(ROOT)).toEqual([]);

    // A fixture repository with a planted account id, and ids that merely contain 12 digits in a row.
    const fixture = mkdtempSync(join(tmpdir(), "twelve-digits-"));
    try {
        execFileSync("git", ["init", "--quiet"], { cwd: fixture });
        mkdirSync(join(fixture, "docs"));
        writeFileSync(
            join(fixture, "docs/hex-ids.md"),
            `image ami-0${"1".repeat(12)}abc and snapshot snap-${"2".repeat(12)}f\n`,
        );
        writeFileSync(join(fixture, "docs/long-run.md"), `${"3".repeat(13)} and ${"4".repeat(11)}\n`);
        writeFileSync(join(fixture, "docs/planted.md"), `first line\nthe account is ${FAKE_ACCOUNT}.\n`);
        writeFileSync(join(fixture, "untracked.md"), `${FAKE_ACCOUNT}\n`);
        execFileSync("git", ["add", "docs"], { cwd: fixture });
        expect(trackedFiles(fixture).sort()).toEqual(["docs/hex-ids.md", "docs/long-run.md", "docs/planted.md"]);
        expect(findTwelveDigitNumbers(fixture)).toEqual([{ file: "docs/planted.md", line: 2 }]);
    } finally {
        rmSync(fixture, { recursive: true, force: true });
    }
});

test("MSC-12: a template test fails when any security group in the stack has an inbound rule", () => {
    const { template } = synth();
    expect(ofType(template, "AWS::EC2::SecurityGroup").length).toBeGreaterThan(0);
    expect(inboundRules(template)).toEqual([]);

    // The VPC's default security group is restricted by CDK's custom resource, which removes its rules.
    template.hasResourceProperties("Custom::VpcRestrictDefaultSG", {
        DefaultSecurityGroupId: { "Fn::GetAtt": [Match.stringLikeRegexp("^Vpc"), "DefaultSecurityGroup"] },
    });

    // The check does fail on a stack with an inbound rule, whether CDK writes it inline or as its own resource.
    const inline = new Stack();
    const inlineGroup = new SecurityGroup(inline, "Open", { vpc: new Vpc(inline, "Vpc") });
    inlineGroup.addIngressRule(Peer.anyIpv4(), Port.tcp(22));
    expect(inboundRules(Template.fromStack(inline))).toHaveLength(1);
    const separate = new Stack();
    const vpc = new Vpc(separate, "Vpc");
    new SecurityGroup(separate, "A", { vpc }).addIngressRule(
        new SecurityGroup(separate, "B", { vpc }),
        Port.allTraffic(),
    );
    expect(inboundRules(Template.fromStack(separate))).not.toEqual([]);
});

test("MSC-14: the stack does not read the Crew API key's value", () => {
    const { template } = synth();
    const text = JSON.stringify(template.toJSON());
    // No dynamic reference, which CloudFormation would resolve to the value.
    expect(text).not.toContain("{{resolve:");
    // The secret is imported by ARN, not created or read: no secret resource, and no custom resource
    // other than CDK's restriction of the default security group.
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
    template.resourceCountIs("AWS::SecretsManager::SecretTargetAttachment", 0);
    expect(Object.keys(template.toJSON().Resources).filter((id) => /^Custom|AwsCustomResource/.test(id))).toEqual([
        expect.stringMatching(/^CustomVpcRestrictDefaultSG/),
        expect.stringMatching(/^CustomVpcRestrictDefaultSG/),
    ]);
    expect(ofType(template, "Custom::AWS")).toEqual([]);
    // The only permission to read the value is the instance role's, on that one secret (the construct's).
    const readers = ofType(template, "AWS::IAM::Policy").flatMap((policy) =>
        policy.Properties.PolicyDocument.Statement.filter((statement: { Action: string | string[] }) =>
            [statement.Action].flat().includes("secretsmanager:GetSecretValue"),
        ),
    );
    expect(readers).toHaveLength(1);
    expect(readers[0].Resource).toBe(FAKE_SECRET_ARN);
    // And the source never asks CDK for the value.
    expect(readFileSync(join(ROOT, "src/main.ts"), "utf8")).not.toMatch(
        /SecretValue|secretValue|unsafeUnwrap|resolve:/,
    );
});

test("MSC-15: the stack creates its own VPC and looks nothing up", () => {
    const { template } = synth();
    template.resourceCountIs("AWS::EC2::VPC", 1);
    template.resourceCountIs("AWS::EC2::Subnet", 1);
    template.resourceCountIs("AWS::EC2::InternetGateway", 1);
    template.resourceCountIs("AWS::EC2::NatGateway", 0);
    template.resourceCountIs("AWS::EC2::EIP", 0);
    template.hasResourceProperties("AWS::EC2::Subnet", { MapPublicIpOnLaunch: true });
    template.hasResourceProperties("AWS::EC2::Route", { DestinationCidrBlock: "0.0.0.0/0" });
    // The instance is in that subnet, with a public address.
    template.hasResourceProperties("AWS::AutoScaling::AutoScalingGroup", {
        VPCZoneIdentifier: [{ Ref: Match.stringLikeRegexp("^VpcPublicSubnet1") }],
    });
    template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
        LaunchTemplateData: { NetworkInterfaces: [Match.objectLike({ AssociatePublicIpAddress: true })] },
    });

    // With a concrete account, as at deploy time, CDK asks for no context value: no lookup, so no
    // cdk.context.json. The fake account is built here, never written to a file.
    const { app } = synth(FIXED_SETTINGS, FAKE_ACCOUNT);
    expect(app.synth().manifest.missing ?? []).toEqual([]);
    expect(existsSync(join(ROOT, "cdk.context.json"))).toBe(false);
    expect(trackedFiles(ROOT)).not.toContain("cdk.context.json");
    expect(readFileSync(join(ROOT, "src/main.ts"), "utf8")).not.toMatch(
        /fromLookup|fromLookupAttributes|valueFromLookup/,
    );
});

test("MSC-16: the AMI id is a constant in src/main.ts, and the launch template uses it as it is", () => {
    expect(readFileSync(join(ROOT, "src/main.ts"), "utf8")).toMatch(/^export const MACHINE_IMAGE_ID = "[^"]+";$/m);
    const { template } = synth();
    template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
        LaunchTemplateData: { ImageId: MACHINE_IMAGE_ID },
    });
    // No image is resolved at deploy time from an SSM parameter, which would replace the instance unreviewed.
    expect(JSON.stringify(template.toJSON())).not.toMatch(/aws\/service\/ami|AWS::EC2::Image::Id|resolve:ssm/);
});

test("MSC-19: the stack passes m9g.large as the construct's instance type, on arm64", () => {
    expect(INSTANCE_TYPE).toBe("m9g.large");
    expect(ARCHITECTURE).toBe("arm64");
    synth().template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
        LaunchTemplateData: { InstanceType: "m9g.large" },
    });
});

test("ALARM_EMAIL: the topic gets both alarms' alarm and OK actions, and a subscription when the email is set", () => {
    const { template } = synth();
    template.resourceCountIs("AWS::SNS::Topic", 1);
    template.resourceCountIs("AWS::CloudWatch::Alarm", 2);
    for (const alarm of ofType(template, "AWS::CloudWatch::Alarm")) {
        expect(alarm.Properties.AlarmActions).toEqual([{ Ref: expect.stringMatching(/^AlarmTopic/) }]);
        expect(alarm.Properties.OKActions).toEqual([{ Ref: expect.stringMatching(/^AlarmTopic/) }]);
    }
    template.hasResourceProperties("AWS::SNS::Subscription", {
        Protocol: "email",
        Endpoint: FIXED_SETTINGS[SETTINGS.alarmEmail],
    });

    for (const unset of [undefined, ""]) {
        const without = synth({
            [SETTINGS.crewApiKeySecretArn]: FAKE_SECRET_ARN,
            [SETTINGS.alarmEmail]: unset,
        }).template;
        without.resourceCountIs("AWS::SNS::Topic", 1);
        without.resourceCountIs("AWS::SNS::Subscription", 0);
    }
    expect(() => synth({ ...FIXED_SETTINGS, [SETTINGS.alarmEmail]: "not an email" })).toThrow(/ALARM_EMAIL/);
});

test("the template matches its snapshot, which a bump of a constant changes in one place", async () => {
    const text = snapshotOf(synth().template);
    // The snapshot is public: it holds no 12-digit number.
    expect(text).not.toMatch(/\b\d{12}\b/);
    await expect(text).toMatchFileSnapshot("__snapshots__/MySharedKiroCrew.template.json");
});
