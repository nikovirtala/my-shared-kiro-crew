/**
 * The preflights (deploy.toml, `[[preflight]]`), run as the deploy role before anything deploys: the secret
 * has a current value (MSC-7, EX-2) and the image is a NitroTPM one (MSC-20). The decisions are tested on
 * their own, then through the real preflight list of deploy.toml with a fake `aws` on PATH, and against the
 * AWS Emulator in emulator.test.ts.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aws, type Exec, preflightCheck } from "@nikovirtala/deployment";
import { describe, expect, it } from "vitest";
import { MACHINE_IMAGE_ID } from "../../src/main.ts";
import { REGION, SECRET_NAME } from "../src/names.ts";
import { checkImage, type ImageDescription } from "../src/preflight/image.ts";
import { checkSecret, type SecretDescription } from "../src/preflight/secret.ts";
import { config, ROOT } from "./helpers.ts";

const IMAGE_ID = "ami-0123456789abcdef0";
const GOOD_IMAGE: ImageDescription = {
    ImageId: IMAGE_ID,
    State: "available",
    Architecture: "arm64",
    TpmSupport: "v2.0",
    BootMode: "uefi",
};
const imageOf = (image: ImageDescription | undefined) => () => image;
const secretOf = (secret: SecretDescription | undefined) => () => secret;

describe("MSC-7: the secret preflight refuses a deploy whose Crew API key has no value (EX-2)", () => {
    it("MSC-7: passes a secret with a version marked AWSCURRENT, whatever else it has", () => {
        const secret = { VersionIdsToStages: { "v-1": ["AWSPREVIOUS"], "v-2": ["AWSCURRENT"] } };
        expect(checkSecret(SECRET_NAME, REGION, secretOf(secret))).toBeUndefined();
    });

    it("MSC-7: refuses a secret that does not exist, naming it and the Region", () => {
        const refusal = checkSecret(SECRET_NAME, REGION, secretOf(undefined));
        expect(refusal).toContain(`${SECRET_NAME} does not exist in ${REGION}`);
    });

    it("MSC-7 (EX-2): refuses a secret with no version at all: it was created and never given the key", () => {
        const refusal = checkSecret(SECRET_NAME, REGION, secretOf({ Name: SECRET_NAME }));
        expect(refusal).toContain("no version marked AWSCURRENT");
        expect(refusal).toContain("docs/setup.md");
    });

    it("MSC-7 (EX-2): refuses a secret whose versions are all something else than AWSCURRENT", () => {
        const secret = { VersionIdsToStages: { "v-1": ["AWSPREVIOUS"], "v-2": [] as string[] } };
        expect(checkSecret(SECRET_NAME, REGION, secretOf(secret))).toContain("no version marked AWSCURRENT");
    });

    it("MSC-7: refuses a secret scheduled for deletion, even with a current version", () => {
        const secret = { DeletedDate: "2026-12-01T00:00:00Z", VersionIdsToStages: { "v-1": ["AWSCURRENT"] } };
        expect(checkSecret(SECRET_NAME, REGION, secretOf(secret))).toContain("scheduled for deletion");
    });

    it("MSC-7: is listed in deploy.toml twice, for the ARN the setting names and for the current version, as the deploy role", () => {
        expect(config.raw.preflight).toContainEqual({ kind: "secret", setting: "CREW_API_KEY_SECRET_ARN" });
        expect(config.raw.preflight).toContainEqual({
            kind: "command",
            argv: ["node", "pipeline/scripts/preflight-secret.ts"],
            why: "the Crew API key's secret has no current value",
        });
    });
});

describe("MSC-20: the image preflight refuses a deploy whose image is not a NitroTPM one", () => {
    it("MSC-20: accepts an available arm64 image with TpmSupport v2.0 and BootMode uefi", () => {
        expect(checkImage(IMAGE_ID, REGION, imageOf(GOOD_IMAGE))).toBeUndefined();
    });

    it("MSC-20: refuses the placeholder in src/main.ts without calling AWS, and says to run scripts/tpm-image.sh", () => {
        const describe = () => {
            throw new Error("the placeholder must be refused before any call");
        };
        const refusal = checkImage("ami-PLACEHOLDER-run-scripts-tpm-image-sh", REGION, describe);
        expect(refusal).toContain("not an image id");
        expect(refusal).toContain("scripts/tpm-image.sh");
        expect(refusal).toContain("src/main.ts");
    });

    it("MSC-20: refuses an image without TpmSupport (Amazon's own Amazon Linux AMIs have none)", () => {
        const { TpmSupport: _tpm, ...withoutTpm } = GOOD_IMAGE;
        const refusal = checkImage(IMAGE_ID, REGION, imageOf(withoutTpm));
        expect(refusal).toContain("TpmSupport is not set, not v2.0");
        expect(refusal).toContain("scripts/tpm-image.sh");
    });

    it("MSC-20: refuses an image that is not arm64", () => {
        expect(checkImage(IMAGE_ID, REGION, imageOf({ ...GOOD_IMAGE, Architecture: "x86_64" }))).toContain(
            "architecture is x86_64, not arm64",
        );
    });

    it("MSC-20: refuses a legacy BIOS image, and an image that is not available", () => {
        expect(checkImage(IMAGE_ID, REGION, imageOf({ ...GOOD_IMAGE, BootMode: "legacy-bios" }))).toContain(
            "BootMode is legacy-bios, not uefi",
        );
        expect(checkImage(IMAGE_ID, REGION, imageOf({ ...GOOD_IMAGE, State: "pending" }))).toContain(
            "state is pending, not available",
        );
    });

    it("MSC-20: refuses an image that does not exist, and names every problem of one that has several", () => {
        expect(checkImage(IMAGE_ID, REGION, imageOf(undefined))).toContain(`does not exist in ${REGION}`);
        const refusal = checkImage(IMAGE_ID, REGION, imageOf({ State: "available", Architecture: "x86_64" }));
        expect(refusal).toContain("not arm64");
        expect(refusal).toContain("TpmSupport");
        expect(refusal).toContain("BootMode");
    });

    it("MSC-20: is listed in deploy.toml as a command run as the deploy role", () => {
        expect(config.raw.preflight).toContainEqual({
            kind: "command",
            argv: ["node", "pipeline/scripts/preflight-image.ts"],
            why: "the instance image cannot be the crew's",
        });
    });

    it("MSC-20: src/main.ts's constant is the one the script reads: a placeholder now, an image id after task 1.3", () => {
        expect(MACHINE_IMAGE_ID).toMatch(/^(ami-[0-9a-f]{8,17}|ami-PLACEHOLDER-run-scripts-tpm-image-sh)$/);
    });
});

describe("the preflights of deploy.toml, run by @nikovirtala/deployment with a fake `aws`", () => {
    /** A directory with an `aws` that answers describe-secret and describe-images from the environment. */
    function fakeAws(answers: { secret?: string; images?: string }): Record<string, string | undefined> {
        const dir = mkdtempSync(join(tmpdir(), "preflight-"));
        mkdirSync(join(dir, "bin"));
        const script = `#!/usr/bin/env bash
case "$1 $2" in
  "secretsmanager describe-secret")
    ${answers.secret ? `echo '${answers.secret}'` : `echo "An error occurred (ResourceNotFoundException) when calling the DescribeSecret operation: Secrets Manager can't find the specified secret." >&2; exit 254`};;
  "ec2 describe-images")
    ${answers.images ? `echo '${answers.images}'` : `echo "An error occurred (InvalidAMIID.NotFound) when calling the DescribeImages operation: The image id does not exist" >&2; exit 254`};;
  *) echo "unexpected: $*" >&2; exit 2;;
esac
`;
        writeFileSync(join(dir, "bin", "aws"), script);
        chmodSync(join(dir, "bin", "aws"), 0o755);
        return { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir };
    }

    /** What the run does with deploy.toml's preflights: the library's own `preflightCheck`, with real child processes. */
    function runPreflights(env: Record<string, string | undefined>): string[] {
        const exec: Exec = (command, args, options) => {
            const r = spawnSync(command, [...args], {
                cwd: options.cwd,
                env: options.env as NodeJS.ProcessEnv,
                encoding: "utf8",
            });
            return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        };
        // The fake `aws` answers the built-in `secret` check too; the settings the run read are the setting's ARN.
        const aws = new Aws(REGION, exec, env);
        const settings = {
            CREW_API_KEY_SECRET_ARN: `arn:aws:secretsmanager:${REGION}:${"7".repeat(12)}:secret:${SECRET_NAME}-AbC123`,
        };
        return config.raw.preflight.flatMap((c) => preflightCheck(c, settings, aws, exec, env, ROOT) ?? []);
    }

    it("MSC-7 (EX-2): refuses a secret that exists with no AWSCURRENT version, and the message says it has no current value", () => {
        const env = fakeAws({ secret: JSON.stringify({ Name: SECRET_NAME }) });
        const refusals = runPreflights(env);
        expect(refusals.find((r) => r.includes("no current value"))).toContain("no version marked AWSCURRENT");
    });

    it("MSC-7: refuses a secret that does not exist, from both preflights", () => {
        const refusals = runPreflights(fakeAws({}));
        expect(refusals.filter((r) => /secret/.test(r)).length).toBeGreaterThanOrEqual(2);
        expect(refusals.join("\n")).toContain("does not exist");
    });

    it("MSC-7: passes a secret with a current version", () => {
        const secret = JSON.stringify({ Name: SECRET_NAME, VersionIdsToStages: { v1: ["AWSCURRENT"] } });
        const refusals = runPreflights(fakeAws({ secret }));
        expect(refusals.filter((r) => /secret|AWSCURRENT/.test(r))).toEqual([]);
    });

    it("MSC-20: refuses the image src/main.ts names while it is the placeholder, with no call to AWS", () => {
        const refusals = runPreflights(fakeAws({ secret: "{}" }));
        const image = refusals.find((r) => r.includes("instance image"));
        if (MACHINE_IMAGE_ID.startsWith("ami-PLACEHOLDER")) {
            expect(image).toContain("scripts/tpm-image.sh");
        } else {
            // After task 1.3 the id is real, and the fake `aws` has no such image.
            expect(image).toContain("does not exist");
        }
    });
});
