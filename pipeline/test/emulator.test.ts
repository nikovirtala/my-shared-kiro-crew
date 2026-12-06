/**
 * The preflights and the smoke checks against the AWS Emulator: their AWS calls exist there, so they run end to
 * end through the real AWS CLI, with no call stubbed. The emulator holds the Crew API key's secret (with and
 * without a value, EX-2), images registered with and without NitroTPM (MSC-20), the stack with the construct's
 * output, an Auto Scaling group with an instance, and the Connected metric.
 *
 * The emulator does not evaluate IAM, so what the roles may call is the simulation's business (MSC-9), and
 * the emulator never refuses the checks for a missing permission. The AWS CLI checks every flag against its own
 * model before sending, so a flag the CLI does not have fails here as it would on AWS.
 *
 * The suite needs `aws-emulator` and the AWS CLI on PATH. Without them it is skipped, and says so; the
 * image-script workflow sets EMULATOR_REQUIRED=1 so that a CI run cannot skip it silently.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOnlyAws, runChecks } from "@nikovirtala/deployment";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REGION, SECRET_NAME, SERVICE_STACK_NAME } from "../src/names.ts";
import { awsDescribers } from "../src/preflight/aws.ts";
import { checkImage } from "../src/preflight/image.ts";
import { checkSecret } from "../src/preflight/secret.ts";
import { CHECKS, checksFor } from "../src/smoke/checks.ts";
import { ROOT } from "./helpers.ts";

const found = spawnSync("bash", ["-c", "command -v aws-emulator && command -v aws"], { encoding: "utf8" });
const available = found.status === 0;
if (!available) {
    const why =
        "aws-emulator or the AWS CLI is not on PATH (install: https://docs.aws.amazon.com/emulator/latest/userguide/)";
    console.warn(`pipeline emulator suite SKIPPED: ${why}`);
    if (process.env.EMULATOR_REQUIRED === "1") throw new Error(`EMULATOR_REQUIRED=1, but ${why}`);
}

describe.skipIf(!available)(
    "the preflights and the smoke checks against the AWS Emulator",
    { timeout: 120_000 },
    () => {
        let emulator: ChildProcess;
        let home: string;
        let env: Record<string, string> = {};

        /** Runs the real AWS CLI against the emulator. */
        const aws = (...args: string[]): string => {
            const r = spawnSync("aws", [...args, "--region", REGION, "--output", "text"], { env, encoding: "utf8" });
            if (r.status !== 0) throw new Error(`aws ${args.join(" ")}: ${r.stderr}`);
            return r.stdout.trim();
        };
        const readOnly = () => readOnlyAws({ region: REGION, env });
        const describers = () => awsDescribers(REGION, env);

        beforeAll(async () => {
            home = mkdtempSync(join(tmpdir(), "pipeline-emulator-"));
            emulator = spawn("aws-emulator", ["-p", "0", "-t", "off"], {
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, HOME: home },
            });
            const info = await new Promise<{
                endpoint_url: string;
                config_file: string;
                ca_file: string;
                credentials?: string;
            }>((resolve, reject) => {
                let credentials: string | undefined;
                let buffer = "";
                const timer = setTimeout(() => reject(new Error(`the emulator did not start: ${buffer}`)), 30_000);
                emulator.stdout?.on("data", (chunk: Buffer) => {
                    buffer += chunk.toString();
                    for (const line of buffer.split("\n")) {
                        try {
                            const fields = JSON.parse(line).fields ?? {};
                            if (fields.credentials_file) credentials = fields.credentials_file;
                            if (fields.endpoint_url) {
                                clearTimeout(timer);
                                resolve({ ...fields, credentials });
                            }
                        } catch {
                            // not a JSON line
                        }
                    }
                });
                emulator.on("exit", (code) => reject(new Error(`the emulator exited with ${code}: ${buffer}`)));
            });
            for (let i = 0; i < 30; i++) {
                const health = spawnSync("curl", [
                    "-sf",
                    "--cacert",
                    info.ca_file,
                    `${info.endpoint_url}/__admin/health`,
                ]);
                if (health.status === 0) break;
                await new Promise((r) => setTimeout(r, 500));
            }
            // The environment holds no real credentials: the emulator's keys, or none at all.
            const clean = { ...process.env };
            for (const name of Object.keys(clean)) {
                if (/^AWS_/.test(name)) delete clean[name];
            }
            env = {
                ...(clean as Record<string, string>),
                HOME: home,
                AWS_ENDPOINT_URL: info.endpoint_url,
                AWS_CONFIG_FILE: info.config_file,
                AWS_CA_BUNDLE: info.ca_file,
                AWS_EC2_METADATA_DISABLED: "true",
                AWS_PAGER: "",
                ...(info.credentials ? { AWS_SHARED_CREDENTIALS_FILE: info.credentials } : {}),
            };
            // Never let the tests reach a real account: the emulator's account is twelve zeros.
            expect(aws("sts", "get-caller-identity", "--query", "Account")).toBe("0".repeat(12));
        }, 60_000);

        afterAll(() => {
            emulator?.kill();
            if (home) rmSync(home, { recursive: true, force: true });
        });

        describe("the secret preflight (MSC-7, EX-2)", () => {
            it("MSC-7: refuses a secret that does not exist", () => {
                expect(checkSecret(SECRET_NAME, REGION, describers().secret)).toContain("does not exist");
            });

            it("MSC-7 (EX-2): refuses a secret that exists with no value, and passes it once the key is in it", () => {
                aws("secretsmanager", "create-secret", "--name", SECRET_NAME, "--query", "ARN");
                const refusal = checkSecret(SECRET_NAME, REGION, describers().secret);
                expect(refusal).toContain("no version marked AWSCURRENT");

                // The script, as the pipeline runs it as the deploy role: its words are what the topic is sent.
                const script = spawnSync("node", ["pipeline/scripts/preflight-secret.ts"], {
                    cwd: ROOT,
                    env,
                    encoding: "utf8",
                });
                expect(script.status).toBe(1);
                expect(script.stdout).toContain("REFUSED");
                expect(script.stdout).toContain("no version marked AWSCURRENT");

                aws(
                    "secretsmanager",
                    "put-secret-value",
                    "--secret-id",
                    SECRET_NAME,
                    "--secret-string",
                    "a-key-that-is-made-up",
                );
                expect(checkSecret(SECRET_NAME, REGION, describers().secret)).toBeUndefined();
                const passing = spawnSync("node", ["pipeline/scripts/preflight-secret.ts"], {
                    cwd: ROOT,
                    env,
                    encoding: "utf8",
                });
                expect(passing.status).toBe(0);
                expect(passing.stdout).toContain("has a version marked AWSCURRENT");
                // The preflight asked for versions, never for the value: nothing it printed holds it.
                expect(passing.stdout + passing.stderr).not.toContain("a-key-that-is-made-up");
            });
        });

        describe("the image preflight (MSC-20)", () => {
            /** An arm64 image from a snapshot of a fresh volume, with or without NitroTPM. */
            const register = (name: string, extra: string[]): string => {
                const volume = aws(
                    "ec2",
                    "create-volume",
                    "--availability-zone",
                    "eu-west-1a",
                    "--size",
                    "8",
                    "--query",
                    "VolumeId",
                );
                const snapshot = aws("ec2", "create-snapshot", "--volume-id", volume, "--query", "SnapshotId");
                return aws(
                    "ec2",
                    "register-image",
                    "--name",
                    name,
                    "--architecture",
                    "arm64",
                    "--virtualization-type",
                    "hvm",
                    "--root-device-name",
                    "/dev/xvda",
                    "--block-device-mappings",
                    `DeviceName=/dev/xvda,Ebs={SnapshotId=${snapshot}}`,
                    "--query",
                    "ImageId",
                    ...extra,
                );
            };

            it("MSC-20: accepts an arm64 image registered with TpmSupport v2.0 and BootMode uefi", () => {
                const image = register("crew-good", ["--tpm-support", "v2.0", "--boot-mode", "uefi"]);
                expect(checkImage(image, REGION, describers().image)).toBeUndefined();
            });

            it("MSC-20: refuses an arm64 image without TpmSupport, as Amazon Linux's own are", () => {
                const image = register("crew-no-tpm", ["--boot-mode", "uefi"]);
                expect(checkImage(image, REGION, describers().image)).toContain("TpmSupport is not set, not v2.0");
            });

            it("MSC-20: refuses an x86_64 image, and an image that does not exist", () => {
                const x86 = aws("ec2", "describe-images", "--query", "Images[?Architecture=='x86_64'] | [0].ImageId");
                expect(checkImage(x86, REGION, describers().image)).toContain("not arm64");
                expect(checkImage("ami-0123456789abcdef0", REGION, describers().image)).toContain("does not exist");
            });

            it("MSC-20: refuses the placeholder in src/main.ts before any call, whatever the emulator holds", () => {
                expect(checkImage("ami-PLACEHOLDER-run-scripts-tpm-image-sh", REGION, describers().image)).toContain(
                    "scripts/tpm-image.sh",
                );
            });
        });

        describe("the smoke checks (MSC-10, MSC-11, MSC-17)", () => {
            const FAST = {
                sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
                intervalMs: 200,
                timeoutMs: 1_000,
            };
            const results = () => runChecks(checksFor(FAST), { aws: readOnly() });
            const verdicts = (rs: Awaited<ReturnType<typeof results>>) =>
                Object.fromEntries(rs.map((r) => [r.name, r.status]));
            let instance = "";

            it("MSC-10: FAILs every check that needs the stack when there is none", async () => {
                const rs = await results();
                expect(verdicts(rs)).toEqual({
                    "the stack is deployed and has its outputs": "FAIL",
                    "one instance in service": "FAIL",
                    "instance status": "FAIL",
                    Connected: "FAIL",
                });
            });

            it("MSC-10, MSC-11: FAILs with the stack and no instance in service, and no Connected datapoint", async () => {
                const dir = mkdtempSync(join(tmpdir(), "stack-"));
                const template = join(dir, "template.json");
                const body = JSON.stringify({
                    Resources: { Queue: { Type: "AWS::SQS::Queue" } },
                    // The construct's own output name, as the template of src/main.ts has it.
                    Outputs: { CrewGroupName68590433: { Value: "crew-group" } },
                });
                spawnSync("bash", ["-c", `printf '%s' '${body}' > ${template}`]);
                aws(
                    "cloudformation",
                    "create-stack",
                    "--stack-name",
                    SERVICE_STACK_NAME,
                    "--template-body",
                    `file://${template}`,
                );
                rmSync(dir, { recursive: true, force: true });

                // A group with no instance: a check waits for one for as long as its polling says, then FAILs.
                const volume = aws(
                    "ec2",
                    "create-volume",
                    "--availability-zone",
                    "eu-west-1a",
                    "--size",
                    "8",
                    "--query",
                    "VolumeId",
                );
                const snapshot = aws("ec2", "create-snapshot", "--volume-id", volume, "--query", "SnapshotId");
                const image = aws(
                    "ec2",
                    "register-image",
                    "--name",
                    "crew-smoke",
                    "--architecture",
                    "arm64",
                    "--virtualization-type",
                    "hvm",
                    "--root-device-name",
                    "/dev/xvda",
                    "--block-device-mappings",
                    `DeviceName=/dev/xvda,Ebs={SnapshotId=${snapshot}}`,
                    "--tpm-support",
                    "v2.0",
                    "--boot-mode",
                    "uefi",
                    "--query",
                    "ImageId",
                );
                aws(
                    "ec2",
                    "create-launch-template",
                    "--launch-template-name",
                    "crew-launch-template",
                    "--launch-template-data",
                    JSON.stringify({ ImageId: image, InstanceType: "m9g.large" }),
                );
                aws(
                    "autoscaling",
                    "create-auto-scaling-group",
                    "--auto-scaling-group-name",
                    "crew-group",
                    "--launch-template",
                    "LaunchTemplateName=crew-launch-template,Version=$Latest",
                    "--min-size",
                    "0",
                    "--max-size",
                    "2",
                    "--desired-capacity",
                    "0",
                    "--availability-zones",
                    "eu-west-1a",
                );
                instance = aws(
                    "ec2",
                    "run-instances",
                    "--image-id",
                    image,
                    "--instance-type",
                    "m9g.large",
                    "--count",
                    "1",
                    "--placement",
                    "AvailabilityZone=eu-west-1a",
                    "--query",
                    "Instances[0].InstanceId",
                );
                aws("ec2", "wait", "instance-running", "--instance-ids", instance);

                const rs = await results();
                expect(verdicts(rs)).toEqual({
                    "the stack is deployed and has its outputs": "PASS",
                    "one instance in service": "FAIL",
                    "instance status": "INFO",
                    Connected: "FAIL",
                });
                expect(rs.find((r) => r.name === "Connected")?.detail).toBe("no Connected datapoint within 1 seconds");
            });

            it("MSC-10, MSC-17, MSC-11: PASSes with one healthy instance in service, status ok and a Connected datapoint of 1", async () => {
                aws(
                    "autoscaling",
                    "attach-instances",
                    "--auto-scaling-group-name",
                    "crew-group",
                    "--instance-ids",
                    instance,
                );
                aws(
                    "cloudwatch",
                    "put-metric-data",
                    "--namespace",
                    "KiroCrewHost",
                    "--metric-data",
                    "MetricName=Connected,Dimensions=[{Name=ConstructId,Value=Crew}],Value=1,Unit=None",
                );
                const rs = await results();
                expect(verdicts(rs)).toEqual({
                    "the stack is deployed and has its outputs": "PASS",
                    "one instance in service": "PASS",
                    "instance status": "PASS",
                    Connected: "PASS",
                });
            });

            it("runs as the pipeline runs it: `node pipeline/scripts/smoke.ts --json`, with the results the stage reads", () => {
                const run = spawnSync("node", ["pipeline/scripts/smoke.ts", "--json"], {
                    cwd: ROOT,
                    env,
                    encoding: "utf8",
                });
                expect(run.status).toBe(0);
                const rs = JSON.parse(run.stdout) as Array<{ name: string; status: string }>;
                expect(rs.map((r) => r.name)).toEqual(CHECKS.map((c) => c.name));
                expect(rs.every((r) => r.status === "PASS")).toBe(true);
            });

            it("MSC-10: FAILs when the group reports its instance Unhealthy (the last test: the emulator replaces the instance)", async () => {
                aws("autoscaling", "set-instance-health", "--instance-id", instance, "--health-status", "Unhealthy");
                expect(verdicts(await results())["one instance in service"]).toBe("FAIL");
            });
        });
    },
);
