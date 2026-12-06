import { KiroRegion, SharedKiroCrewHost } from "@nikovirtala/cdk-shared-kiro-crew-host";
import { App, Stack, type StackProps } from "aws-cdk-lib";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { InstanceArchitecture, InstanceType, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";

// The design is docs/design/my-shared-crew.md. Everything a pull request reviews, an upgrade
// above all, is a constant in this block; the template snapshot shows what changing one does.

/** The stack's name, and the name the pipeline's smoke checks read the outputs of. */
export const STACK_NAME = "MySharedKiroCrew";

/**
 * The construct's id. The host publishes its `Connected` metric with this id as the `ConstructId` dimension, and
 * names its outputs after it (`CrewGroupName...`), so the pipeline's smoke checks read both through this constant.
 */
export const CREW_CONSTRUCT_ID = "Crew";

/** The Region the crew's host runs in (ADR 301zt71h). It need not match the Kiro profile's. */
export const REGION = "eu-west-1";

/**
 * The Availability Zone of the host's one subnet (MSC-1). The data volume lives in it, so moving it
 * is a restore from a snapshot. It must offer `m9g.large` in the deploying account: check it with
 * `aws ec2 describe-instance-type-offerings --location-type availability-zone` before the first deploy.
 */
export const AVAILABILITY_ZONE = "eu-west-1c";

/** The Region of the Kiro profile, where the crew was created and where its relay lease is taken (MSC-3, ADR j4zx1fcc). */
export const KIRO_REGION = KiroRegion.US_EAST_1;

/** The Kiro Crew release the host installs (MSC-2): the newest the stable channel's signed manifest serves to `cli.sh --version`. */
export const KIRO_CREW_VERSION = "0.14.2";

/** The kiro-cli release the host installs beside Kiro Crew: the newest on the stable channel. */
export const KIRO_CLI_VERSION = "3.8.2";

/**
 * The SHA-256 of that release's `kirocli-aarch64-linux-musl.zip`, the build for the instance's
 * architecture. Kiro publishes it at
 * https://prod.download.cli.kiro.dev/stable/<version>/kirocli-aarch64-linux-musl.zip.sha256.
 * Raise it together with KIRO_CLI_VERSION.
 */
export const KIRO_CLI_SHA256 = "29649dc29eaed38248d974d180682a1b41b96b64fc2b09ba365bdd23a9cdaa67";

/** The instance type (MSC-19, ADR x5ty96pb): 2 vCPU, 8 GiB, Graviton5, with NitroTPM. A replacement must support NitroTPM too. */
export const INSTANCE_TYPE = "m9g.large";

/** The instance's CPU architecture, which must match INSTANCE_TYPE (MSC-19). */
export const ARCHITECTURE = InstanceArchitecture.ARM_64;

/**
 * The image the instance launches (MSC-16, ADR ww8s770g): our own copy of Amazon Linux 2023 arm64,
 * registered with NitroTPM and UEFI by `scripts/tpm-image.sh`, which prints this line.
 *
 * It is a placeholder, and deliberately not an image id: the pipeline's preflight refuses a deploy
 * whose image does not read `arm64`, `v2.0` and `uefi`, so nothing deploys until task 1.3 runs the
 * script and puts the id it prints here.
 */
export const MACHINE_IMAGE_ID = "ami-PLACEHOLDER-run-scripts-tpm-image-sh";

/**
 * The settings the stack reads, as CDK context keys (`cdk -c key=value`). The deployment maps its
 * settings in SSM to these flags, so each is named here and nowhere else.
 */
export const SETTINGS = {
    /** CREW_API_KEY_SECRET_ARN (required): the full ARN of the secret that holds the Crew API key. */
    crewApiKeySecretArn: "crewApiKeySecretArn",
    /** ALARM_EMAIL (optional): an address the alarm topic sends the construct's alarms to. */
    alarmEmail: "alarmEmail",
} as const;

/** A full Secrets Manager ARN in the host's Region: the name, then the six characters Secrets Manager appends. */
const SECRET_ARN = new RegExp(`^arn:aws:secretsmanager:${REGION}:\\d{12}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$`);

/** What `SharedCrewStack` needs besides the settings, which it reads from the app's context. */
export type SharedCrewStackProps = StackProps;

/**
 * The shared Kiro Crew: the construct in a VPC of its own, and a topic for its alarms.
 *
 * The stack never reads the Crew API key's value. The construct gets the secret's ARN only, and the
 * instance reads the value at boot.
 */
export class SharedCrewStack extends Stack {
    /**
     * The one zone the stack uses. Without this, a stack with a concrete account asks CDK for the
     * account's zones, a lookup that writes the account id into cdk.context.json and needs
     * credentials at synth time (MSC-15). The VPC checks its zone against this list.
     */
    override get availabilityZones(): string[] {
        return [AVAILABILITY_ZONE];
    }

    constructor(scope: Construct, id: string, props: SharedCrewStackProps = {}) {
        super(scope, id, props);

        const secretArn = this.crewApiKeySecretArn();
        const alarmEmail = this.alarmEmail();

        // The stack's own VPC, so that no lookup writes the account id into cdk.context.json (MSC-15):
        // one public subnet, an internet gateway and no NAT gateway (ADR qngy775c).
        const vpc = new Vpc(this, "Vpc", {
            availabilityZones: [AVAILABILITY_ZONE],
            subnetConfiguration: [{ name: "Public", subnetType: SubnetType.PUBLIC, cidrMask: 24 }],
            natGateways: 0,
            // Leaves the VPC's default security group with no rules, inbound ones included (MSC-12).
            restrictDefaultSecurityGroup: true,
        });

        const crew = new SharedKiroCrewHost(this, CREW_CONSTRUCT_ID, {
            vpc,
            vpcSubnets: { subnetType: SubnetType.PUBLIC, availabilityZones: [AVAILABILITY_ZONE] },
            associatePublicIpAddress: true,
            apiKeySecret: Secret.fromSecretCompleteArn(this, "CrewApiKey", secretArn),
            kiroRegion: KIRO_REGION,
            kiroCrewVersion: KIRO_CREW_VERSION,
            kiroCliVersion: KIRO_CLI_VERSION,
            kiroCliSha256: KIRO_CLI_SHA256,
            instanceType: new InstanceType(INSTANCE_TYPE),
            architecture: ARCHITECTURE,
            machineImageId: MACHINE_IMAGE_ID,
        });

        // Both alarms tell the topic when they fire and when they recover.
        const alarmTopic = new Topic(this, "AlarmTopic", { displayName: "Shared Kiro Crew alarms" });
        for (const alarm of [crew.connectedAlarm, crew.noInstanceAlarm]) {
            alarm.addAlarmAction(new SnsAction(alarmTopic));
            alarm.addOkAction(new SnsAction(alarmTopic));
        }
        if (alarmEmail) {
            alarmTopic.addSubscription(new EmailSubscription(alarmEmail));
        }
    }

    /** CREW_API_KEY_SECRET_ARN: required, and checked, so a typo fails here instead of at the instance's boot. */
    private crewApiKeySecretArn(): string {
        const value: unknown = this.node.tryGetContext(SETTINGS.crewApiKeySecretArn);
        const name = `CREW_API_KEY_SECRET_ARN (context "${SETTINGS.crewApiKeySecretArn}")`;
        if (value === undefined || value === null || value === "") {
            throw new Error(
                `${name} is not set: pass the full ARN of the Crew API key's secret with -c ${SETTINGS.crewApiKeySecretArn}=<arn>`,
            );
        }
        if (typeof value !== "string" || !SECRET_ARN.test(value)) {
            throw new Error(
                `${name} is not the full ARN of a Secrets Manager secret in ${REGION}: expected arn:aws:secretsmanager:${REGION}:<account id>:secret:<name>-<6 characters>`,
            );
        }
        return value;
    }

    /** ALARM_EMAIL: optional; a blank value is the same as none. */
    private alarmEmail(): string | undefined {
        const value: unknown = this.node.tryGetContext(SETTINGS.alarmEmail);
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        if (typeof value !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
            throw new Error(`ALARM_EMAIL (context "${SETTINGS.alarmEmail}") is not an email address`);
        }
        return value;
    }
}

/** What `createApp` takes: the account to deploy to and the settings, as `cdk -c` would give them. */
export interface CreateAppOptions {
    /** The account, from CDK_DEFAULT_ACCOUNT at synth time. Never a file: the repository is public. */
    readonly account?: string;
    /** Context values: the settings above. */
    readonly context?: Record<string, unknown>;
}

/** The app: one stack, in the Region constant. */
export function createApp(options: CreateAppOptions = {}): { app: App; stack: SharedCrewStack } {
    const app = new App({ context: options.context });
    const stack = new SharedCrewStack(app, STACK_NAME, { env: { account: options.account, region: REGION } });
    return { app, stack };
}

if (import.meta.main) {
    createApp({ account: process.env.CDK_DEFAULT_ACCOUNT }).app.synth();
}
