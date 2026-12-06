import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// scripts/tpm-image.sh runs end to end against the AWS Emulator: the copy, the waits, the reads, the
// registration with NitroTPM and UEFI, the read-back check and the deregistration of the copy. The
// emulator supports every call the script makes, `register-image --tpm-support` included, so no call is
// stubbed, except in the one test that makes the read-back fail (below). The emulator does not evaluate
// IAM; the AWS CLI checks every flag against its own model before sending, so a flag the CLI does not
// have fails here as it would on AWS.
//
// The suite needs `aws-emulator` and the AWS CLI on PATH. Without them it is skipped, and says so; the
// image-script workflow sets EMULATOR_REQUIRED=1 so that a CI run cannot skip it silently.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/tpm-image.sh");
const SSM_PARAMETER = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64";

const found = spawnSync("bash", ["-c", "command -v aws-emulator && command -v aws"], { encoding: "utf8" });
const available = found.status === 0;
if (!available) {
    const why =
        "aws-emulator or the AWS CLI is not on PATH (install: https://docs.aws.amazon.com/emulator/latest/userguide/)";
    console.warn(`image script suite SKIPPED: ${why}`);
    if (process.env.EMULATOR_REQUIRED === "1") throw new Error(`EMULATOR_REQUIRED=1, but ${why}`);
}

/**
 * An `aws` that goes first on the script's PATH. It writes each call and its answer to the transcript and
 * runs the real AWS CLI, which talks to the emulator. With STUB_BLANK_TPM set it answers one call itself:
 * the read-back of the new image's TpmSupport, BootMode and Architecture, with no TpmSupport.
 */
const SHIM = `#!/usr/bin/env bash
set -u
{ printf 'aws'; printf ' %q' "$@"; printf '\\n'; } >> "$TRANSCRIPT"
if [[ -n "\${STUB_BLANK_TPM:-}" && "$*" == *"describe-images"* && "$*" == *"TpmSupport"* ]]; then
    out=$'None\\tuefi\\tarm64'
    echo "  (stubbed) -> $out" >> "$TRANSCRIPT"
    echo "$out"
    exit 0
fi
out="$("$REAL_AWS" "$@" 2> "$TRANSCRIPT.err")"
status=$?
{ echo "  -> exit $status"; if [[ -n "$out" ]]; then echo "$out" | sed 's/^/     /'; fi; [[ -s "$TRANSCRIPT.err" ]] && sed 's/^/     stderr: /' "$TRANSCRIPT.err"; } >> "$TRANSCRIPT"
[[ -n "$out" ]] && echo "$out"
cat "$TRANSCRIPT.err" >&2
exit $status
`;

// Every run makes about a dozen AWS CLI calls, each a process of its own: allow a minute.
describe.skipIf(!available)("scripts/tpm-image.sh against the AWS Emulator", { timeout: 90_000 }, () => {
    let emulator: ChildProcess;
    let home: string;
    let transcript: string;
    let env: Record<string, string> = {};
    let x86Image = "";

    /** Runs the real AWS CLI against the emulator, outside the script and the transcript. */
    const aws = (...args: string[]): string => {
        const r = spawnSync(env.REAL_AWS, [...args, "--output", "text"], { env, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`aws ${args.join(" ")}: ${r.stderr}`);
        return r.stdout.trim();
    };

    /** Runs the script, with the shim in front of the real CLI, and logs the run to the transcript. */
    const run = (args: string[], extra: Record<string, string> = {}) => {
        const stubs = Object.keys(extra).length ? `   [stub: ${Object.keys(extra).join(", ")}]` : "";
        writeFileSync(
            transcript,
            `${readFileSync(transcript, "utf8")}\n$ scripts/tpm-image.sh ${args.join(" ")}${stubs}\n`,
        );
        const r = spawnSync("bash", [SCRIPT, ...args], { env: { ...env, ...extra }, encoding: "utf8" });
        writeFileSync(
            transcript,
            `${readFileSync(transcript, "utf8")}  stdout: ${JSON.stringify(r.stdout)}\n  stderr: ${JSON.stringify(r.stderr)}\n  exit status: ${r.status}\n`,
        );
        return r;
    };

    beforeAll(async () => {
        home = mkdtempSync(join(tmpdir(), "tpm-image-"));
        transcript = join(home, "transcript.txt");
        writeFileSync(transcript, "");
        const bin = join(home, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "aws"), SHIM);
        chmodSync(join(bin, "aws"), 0o755);
        const realAws = spawnSync("bash", ["-c", "command -v aws"], { encoding: "utf8" }).stdout.trim();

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
            const health = spawnSync("curl", ["-sf", "--cacert", info.ca_file, `${info.endpoint_url}/__admin/health`]);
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
            PATH: `${bin}:${process.env.PATH}`,
            REAL_AWS: realAws,
            TRANSCRIPT: transcript,
            AWS_ENDPOINT_URL: info.endpoint_url,
            AWS_CONFIG_FILE: info.config_file,
            AWS_CA_BUNDLE: info.ca_file,
            AWS_EC2_METADATA_DISABLED: "true",
            AWS_PAGER: "",
            ...(info.credentials ? { AWS_SHARED_CREDENTIALS_FILE: info.credentials } : {}),
        };
        // Never let the tests reach a real account: the emulator's account is twelve zeros.
        const identity = spawnSync(realAws, ["sts", "get-caller-identity", "--query", "Account", "--output", "text"], {
            env,
            encoding: "utf8",
        });
        expect(identity.stdout.trim()).toBe("0".repeat(12));

        x86Image = aws(
            "ec2",
            "describe-images",
            "--query",
            "Images[?Architecture=='x86_64'] | [0].ImageId",
            "--region",
            "eu-west-1",
        );
        expect(x86Image).toMatch(/^ami-/);
    }, 60_000);

    afterAll(() => {
        emulator?.kill();
        const log = home ? readFileSync(transcript, "utf8") : "";
        if (process.env.ARTIFACTS) {
            mkdirSync(process.env.ARTIFACTS, { recursive: true });
            writeFileSync(join(process.env.ARTIFACTS, "tpm-image-transcript.txt"), log);
        }
        console.info(`tpm-image.sh transcript (calls and answers):\n${log}`);
        if (home) rmSync(home, { recursive: true, force: true });
    });

    test("with no argument it registers the latest Amazon Linux 2023 arm64 image with NitroTPM and UEFI", () => {
        const source = aws(
            "ssm",
            "get-parameter",
            "--region",
            "eu-west-1",
            "--name",
            SSM_PARAMETER,
            "--query",
            "Parameter.Value",
        );
        const r = run([]);
        expect(r.status, r.stderr).toBe(0);

        // stdout is the new id and the line for src/main.ts.
        const [id, instruction, line] = r.stdout.trim().split("\n");
        expect(id).toMatch(/^ami-[0-9a-f]+$/);
        expect(instruction).toBe("Paste this line into src/main.ts:");
        expect(line).toBe(`export const MACHINE_IMAGE_ID = "${id}";`);

        // The registered image reads what the pipeline's preflight needs (MSC-20).
        const image = JSON.parse(
            spawnSync(env.REAL_AWS, ["ec2", "describe-images", "--region", "eu-west-1", "--image-ids", id], {
                env,
                encoding: "utf8",
            }).stdout,
        ).Images[0];
        expect(image).toMatchObject({
            TpmSupport: "v2.0",
            BootMode: "uefi",
            Architecture: "arm64",
            ImdsSupport: "v2.0",
            EnaSupport: true,
            VirtualizationType: "hvm",
            RootDeviceName: "/dev/xvda",
            State: "available",
        });
        expect(image.BlockDeviceMappings).toHaveLength(1);
        expect(image.BlockDeviceMappings[0].Ebs).toMatchObject({ VolumeType: "gp3", DeleteOnTermination: true });
        // Its name carries the source image and the date; its tags say what made it.
        expect(image.Name).toContain(source);
        expect(image.Name).toContain(new Date().toISOString().slice(0, 10));
        expect(image.Tags).toEqual(
            expect.arrayContaining([
                { Key: "CreatedBy", Value: "my-shared-kiro-crew/scripts/tpm-image.sh" },
                { Key: "SourceImageId", Value: source },
            ]),
        );

        // The calls, in order: the intermediate copy is made, then deregistered, and its snapshot is not deleted.
        const calls = readFileSync(transcript, "utf8")
            .split("\n")
            .filter((l) => l.startsWith("aws ec2 ") || l.startsWith("aws ssm "))
            .map((l) => l.split(" ").slice(1, 3).join(" "));
        const first = (call: string) => calls.indexOf(call);
        expect(first("ssm get-parameter")).toBeGreaterThanOrEqual(0);
        expect(first("ec2 copy-image")).toBeLessThan(first("ec2 register-image"));
        expect(first("ec2 register-image")).toBeLessThan(first("ec2 deregister-image"));
        expect(calls).not.toContain("ec2 delete-snapshot");

        // The copy is gone and its snapshot is the new image's root.
        const images = aws(
            "ec2",
            "describe-images",
            "--region",
            "eu-west-1",
            "--owners",
            "self",
            "--query",
            "Images[].ImageId",
        );
        expect(images.split(/\s+/)).toEqual([id]);
        expect(
            aws(
                "ec2",
                "describe-snapshots",
                "--region",
                "eu-west-1",
                "--snapshot-ids",
                image.BlockDeviceMappings[0].Ebs.SnapshotId,
                "--query",
                "Snapshots[0].State",
            ),
        ).toBe("completed");

        // The register-image call has every argument the design names (the AWS CLI reference for
        // `aws ec2 register-image`: --architecture, --virtualization-type, --ena-support, --boot-mode,
        // --tpm-support, --imds-support, --root-device-name, --block-device-mappings, --tag-specifications).
        const register = readFileSync(transcript, "utf8")
            .split("\n")
            .find((l) => l.startsWith("aws ec2 register-image"));
        for (const argument of [
            "--architecture arm64",
            "--virtualization-type hvm",
            "--ena-support",
            "--boot-mode uefi",
            "--tpm-support v2.0",
            "--imds-support v2.0",
            "--root-device-name /dev/xvda",
        ]) {
            expect(register).toContain(argument);
        }
        expect(register).toMatch(/VolumeType=gp3/);
        expect(register).toMatch(/DeleteOnTermination=true/);
    });

    test("given a source image id it copies that image", () => {
        const source = aws(
            "ssm",
            "get-parameter",
            "--region",
            "eu-west-1",
            "--name",
            SSM_PARAMETER,
            "--query",
            "Parameter.Value",
        );
        const r = run([source]);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stderr).toContain(`copying ${source} into the account`);
        expect(r.stdout).toMatch(
            /^ami-[0-9a-f]+\nPaste this line into src\/main\.ts:\nexport const MACHINE_IMAGE_ID = "ami-[0-9a-f]+";\n$/,
        );
    });

    test("it refuses a source that is not an image id, before any call", () => {
        const before = readFileSync(transcript, "utf8")
            .split("\n")
            .filter((l) => l.startsWith("aws ")).length;
        const r = run(["not-an-image"]);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('the source image id must look like ami-0123456789abcdef0; got "not-an-image"');
        expect(
            readFileSync(transcript, "utf8")
                .split("\n")
                .filter((l) => l.startsWith("aws ")).length,
        ).toBe(before);
    });

    test("it refuses a source that is not arm64, before it copies anything", () => {
        const r = run([x86Image]);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(`${x86Image} is x86_64; the crew runs on arm64 (m9g)`);
        expect(r.stdout).toBe("");
        expect(readFileSync(transcript, "utf8")).not.toMatch(new RegExp(`copy-image.*${x86Image}`));
    });

    test("it stops on a failed call and says what it was doing", () => {
        const r = run(["ami-0123456789abcdef0"]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("tpm-image: failed while checking that ami-0123456789abcdef0 is an arm64 image");
        expect(r.stdout).toBe("");
    });

    test("it refuses an image that reads back without NitroTPM, names what it left, and prints no id", () => {
        const r = run([], { STUB_BLANK_TPM: "1" });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(
            /ami-[0-9a-f]+ reads TpmSupport\/BootMode\/Architecture "None uefi arm64"; expected "v2\.0 uefi arm64"/,
        );
        expect(r.stdout).toBe("");
        expect(r.stderr).toMatch(/the new image ami-[0-9a-f]+ was left in eu-west-1/);
    });
});
