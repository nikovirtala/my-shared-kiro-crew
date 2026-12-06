import { createHash } from "node:crypto";
import { Template } from "aws-cdk-lib/assertions";
import { createApp, SETTINGS } from "../src/main.ts";

/** A 12-digit account id, built so that no tracked file holds one (MSC-5). */
export const FAKE_ACCOUNT = "7".repeat(12);

/** A well-formed secret ARN with that fake account. The name and suffix are made up. */
export const FAKE_SECRET_ARN = `arn:aws:secretsmanager:eu-west-1:${FAKE_ACCOUNT}:secret:crew-api-key-AbCdEf`;

/** The settings the tests and the snapshot synthesize with. */
export const FIXED_SETTINGS = {
    [SETTINGS.crewApiKeySecretArn]: FAKE_SECRET_ARN,
    [SETTINGS.alarmEmail]: "crew-alarms@example.com",
};

/** Synthesizes the stack with the given settings, in an environment-agnostic account unless one is given. */
export function synth(context: Record<string, unknown> = FIXED_SETTINGS, account?: string) {
    const { app, stack } = createApp({ account, context });
    return { app, stack, template: Template.fromStack(stack) };
}

/**
 * The template as the snapshot stores it: stable and readable, so that a bump's diff shows only what the bump
 * changes.
 *
 * - The account id in the secret's ARN is masked, so that no 12-digit number reaches a tracked file (MSC-5).
 * - Asset hashes (the VPC's default-security-group restriction ships a Lambda) are masked: they change with
 *   aws-cdk-lib, not with this repository's choices.
 * - The construct's gzipped, base64-encoded bootstrap script is replaced by its digest and line count. A new
 *   construct release changes the digest; the 150 lines of base64 it hides are noise in a review.
 */
export function snapshotOf(template: Template): string {
    const text = JSON.stringify(template.toJSON(), null, 2);
    return `${text
        .replaceAll(FAKE_ACCOUNT, "<account id>")
        .replace(/[0-9a-f]{64}\.(zip|json)/g, "<asset hash>.$1")
        .replace(
            /(base64 -d <<'KIRO_CREW_SCRIPT' \| gunzip > [^\s\\]+\\n)([A-Za-z0-9+/=\\n]+?)(KIRO_CREW_SCRIPT)/g,
            (_match, before: string, encoded: string, after: string) => {
                const lines = encoded.split("\\n").filter(Boolean);
                const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
                return `${before}<bootstrap.sh gzipped and base64-encoded: ${lines.length} lines, sha256 ${digest}>\\n${after}`;
            },
        )}\n`;
}
