/**
 * deploy.toml (read by @nikovirtala/deployment in the pipeline's build) and the names the pipeline stack uses
 * (names.ts) must agree, and the settings must map to the context keys src/main.ts reads.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvFile, resolveSettings } from "@nikovirtala/deployment";
import { describe, expect, it } from "vitest";
import { REGION as CREW_REGION, createApp, SETTINGS, STACK_NAME } from "../../src/main.ts";
import { FIXED_SETTINGS } from "../../test/template.ts";
import {
    FREEZE_PARAMETER,
    GITHUB_TOKEN_SECRET,
    LEDGER_TABLE_NAME,
    NOTIFY_TOPIC_NAME,
    PIPELINE_NAME,
    PIPELINE_STACK_NAME,
    REGION,
    ROLE_NAMES,
    SECRET_NAME,
    SERVICE_STACK_NAME,
    SETTINGS_PREFIX,
    TASK_ROLE_PREFIX,
} from "../src/names.ts";
import { config, FAKE_ACCOUNT, ROOT } from "./helpers.ts";

const example = readFileSync(join(ROOT, "deploy.env.example"), "utf8");
const script = readFileSync(join(ROOT, "scripts/pipeline.sh"), "utf8");
const secretArn = (name = SECRET_NAME, region = CREW_REGION) =>
    `arn:aws:secretsmanager:${region}:${FAKE_ACCOUNT}:secret:${name}-AbC123`;

describe("deploy.toml and the pipeline stack", () => {
    it("name the same ledger, flag, settings, roles, topic, token, pipeline and stack", () => {
        const r = config.raw;
        expect(r.project).toMatchObject({
            name: "my-shared-kiro-crew",
            region: REGION,
            environment: "production",
            repository: "nikovirtala/my-shared-kiro-crew",
        });
        expect(r.pipeline.name).toBe(PIPELINE_NAME);
        expect(r.ledger.table).toBe(LEDGER_TABLE_NAME);
        expect(r.freeze.parameter).toBe(FREEZE_PARAMETER);
        expect(r.settings.prefix).toBe(SETTINGS_PREFIX);
        expect(r.roles).toEqual({ deploy: ROLE_NAMES.deploy, smoke: ROLE_NAMES.smoke, task_prefix: TASK_ROLE_PREFIX });
        expect(r.notify.topic).toBe(NOTIFY_TOPIC_NAME);
        expect(r.provenance.github_token_secret).toBe(GITHUB_TOKEN_SECRET);
        expect(r.target.stacks).toEqual([SERVICE_STACK_NAME]);
    });

    it("take the Region and the stack's name from src/main.ts, and the names follow my-shared-kiro-crew's pattern", () => {
        expect(REGION).toBe(CREW_REGION);
        expect(config.raw.project.region).toBe(CREW_REGION);
        expect(SERVICE_STACK_NAME).toBe(STACK_NAME);
        expect(PIPELINE_STACK_NAME).toBe("MySharedKiroCrewPipelineStack");
        expect(PIPELINE_NAME).toBe("my-shared-kiro-crew-deploy");
        expect(FREEZE_PARAMETER).toBe("/my-shared-kiro-crew/deployment/frozen");
        expect(SETTINGS_PREFIX).toBe("/my-shared-kiro-crew/deployment/settings/");
        for (const name of [
            LEDGER_TABLE_NAME,
            NOTIFY_TOPIC_NAME,
            GITHUB_TOKEN_SECRET,
            ...Object.values(ROLE_NAMES),
            TASK_ROLE_PREFIX,
        ]) {
            expect(name, name).toMatch(/^my-shared-kiro-crew[-/]/);
        }
    });

    it("run the smoke checks and both preflights from files that exist, as the smoke and deploy roles", () => {
        expect(config.raw.smoke.command).toEqual(["node", "pipeline/scripts/smoke.ts"]);
        const commands = config.raw.preflight.flatMap((p) => (p.kind === "command" ? [p.argv.join(" ")] : []));
        expect(commands).toEqual([
            "node pipeline/scripts/preflight-secret.ts",
            "node pipeline/scripts/preflight-image.ts",
        ]);
        for (const file of [...config.raw.smoke.command.slice(1), ...commands.map((c) => c.split(" ")[1] as string)]) {
            expect(() => readFileSync(join(ROOT, file), "utf8"), file).not.toThrow();
        }
    });

    it("have no `stack` preflight: the first run creates the stack", () => {
        expect(config.raw.preflight.map((p) => p.kind)).not.toContain("stack");
        expect(config.raw.preflight[0]).toEqual({ kind: "secret", setting: "CREW_API_KEY_SECRET_ARN" });
    });

    it("MSC-18: pass no rollback trigger", () => {
        expect(config.raw.target.rollback_triggers).toEqual([]);
        expect(config.raw.target.kind).toBe("cdk");
        // A trigger would need cloudwatch:DescribeAlarms, which no role has.
        expect(readFileSync(join(ROOT, "deploy.toml"), "utf8")).toMatch(/^rollback_triggers = \[\]$/m);
        expect(readFileSync(join(ROOT, "deploy.toml"), "utf8")).toContain("ADR g3dkgf04");
    });

    it("deploy the crew with the one stack src/main.ts makes, from the repository root", () => {
        expect(config.raw.target.dir).toBe(".");
        expect(config.raw.target.cdk).toEqual(["pnpm", "exec", "cdk"]);
        expect(config.raw.target.app).toBeUndefined(); // cdk.json says `node src/main.ts`
    });

    it("scripts/pipeline.sh repeats none of the names: it reads them from names.ts", () => {
        expect(script).toContain("pipeline/scripts/names.ts");
        for (const name of [REGION, PIPELINE_STACK_NAME, SETTINGS_PREFIX]) {
            expect(script, name).not.toContain(name);
        }
        // No default account either: the id lives in deploy.env (MSC-5).
        expect(script).not.toMatch(/\b\d{12}\b/);
    });
});

describe("the settings", () => {
    const specs = new Map(config.specs.map((s) => [s.key, s]));

    it("map to the context keys src/main.ts reads, and to no other", () => {
        expect(specs.get("CREW_API_KEY_SECRET_ARN")?.context).toBe(SETTINGS.crewApiKeySecretArn);
        expect(specs.get("ALARM_EMAIL")?.context).toBe(SETTINGS.alarmEmail);
        expect([...specs.keys()].sort()).toEqual(["ALARM_EMAIL", "CREW_API_KEY_SECRET_ARN"]);
        expect(config.specs.map((s) => s.context).sort()).toEqual(Object.values(SETTINGS).sort());
    });

    it("require the secret's ARN, with the effect of its absence, and nothing else", () => {
        expect(specs.get("CREW_API_KEY_SECRET_ARN")?.required).toMatch(/^Without it the deploy is refused/);
        expect(specs.get("ALARM_EMAIL")?.required).toBeUndefined();
    });

    it("accept the full ARN of the secret in eu-west-1, which src/main.ts accepts too, and refuse the rest", () => {
        const pattern = specs.get("CREW_API_KEY_SECRET_ARN")?.pattern as RegExp;
        const good = secretArn();
        expect(pattern.test(good)).toBe(true);
        expect(() => createApp({ context: { ...FIXED_SETTINGS, [SETTINGS.crewApiKeySecretArn]: good } })).not.toThrow();
        for (const bad of [
            secretArn(SECRET_NAME, "us-east-1"),
            secretArn("another-secret"),
            `arn:aws:secretsmanager:${CREW_REGION}:${FAKE_ACCOUNT}:secret:${SECRET_NAME}`, // no suffix: a name, not a full ARN
            good.replace("arn:aws:", "arn:aws-cn:"),
            "crew-api-key",
        ]) {
            expect(pattern.test(bad), bad).toBe(false);
        }
    });

    it("document both in deploy.env.example, and a filled-in example resolves", () => {
        for (const s of config.specs) expect(example, s.key).toMatch(new RegExp(`^${s.key}=`, "m"));
        const filled = { ...parseEnvFile(example), CREW_API_KEY_SECRET_ARN: secretArn() };
        expect(resolveSettings(config.specs, filled).errors).toEqual([]);
        const blank = resolveSettings(config.specs, parseEnvFile(example)).errors;
        expect(blank.map((e) => e.split(" ")[0])).toEqual(["CREW_API_KEY_SECRET_ARN"]);
    });

    it("keep deploy.env out of the repository", () => {
        expect(readFileSync(join(ROOT, ".gitignore"), "utf8")).toMatch(/^\/deploy\.env$/m);
        expect(example).not.toMatch(/\d{12}/);
    });
});
