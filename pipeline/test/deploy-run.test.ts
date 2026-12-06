/**
 * A run of the real deploy.toml: @nikovirtala/deployment's own steps (`buildSteps`) and state machine
 * (`orchestrate`), with the commands they run scripted and the freeze flag and the ledger in memory. It shows
 * what the wiring does on a failed smoke check or deploy (MSC-8) and that a refused preflight deploys nothing
 * and freezes nothing (EX-2), without AWS.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    Aws,
    buildSteps,
    type Exec,
    type ExecResult,
    loadConfig,
    orchestrate,
    runContext,
} from "@nikovirtala/deployment";
import { MemoryFreeze, MemoryLedger } from "@nikovirtala/deployment/testing";
import { describe, expect, it } from "vitest";
import { REGION, SERVICE_STACK_NAME } from "../src/names.ts";
import { FAKE_ACCOUNT, ROOT } from "./helpers.ts";

const COMMIT = "c".repeat(40);
const GOOD = "a".repeat(40);
const ARN = `arn:aws:secretsmanager:${REGION}:${FAKE_ACCOUNT}:secret:my-shared-kiro-crew/crew-api-key-AbC123`;
const ok = (stdout = ""): ExecResult => ({ status: 0, stdout, stderr: "" });

interface Script {
    /** The smoke command's JSON results. */
    smoke?: unknown[];
    /** Command preflights that fail, by script name, with what they print. */
    refuse?: Record<string, string>;
    /** `cdk deploy` fails the first time it runs outside a rollback checkout. */
    deployFails?: boolean;
}

function scenario(script: Script = {}) {
    // A repository root of its own, with the real deploy.toml: the run writes its synthesized template there.
    const root = mkdtempSync(join(tmpdir(), "deploy-run-"));
    cpSync(join(ROOT, "deploy.toml"), join(root, "deploy.toml"));
    const config = loadConfig(join(root, "deploy.toml"));
    const commands: Array<{ line: string; cwd?: string }> = [];
    const exec: Exec = (command, args, options) => {
        const line = [command, ...args].join(" ");
        commands.push({ line, ...(options.cwd ? { cwd: options.cwd } : {}) });
        if (command === "aws") {
            if (line.includes("sts get-caller-identity")) return ok(JSON.stringify({ Account: FAKE_ACCOUNT }));
            if (line.includes("sts assume-role")) {
                return ok(
                    JSON.stringify({ Credentials: { AccessKeyId: "k", SecretAccessKey: "s", SessionToken: "t" } }),
                );
            }
            return ok('"x"');
        }
        if (command === "node") {
            const name = args[0] ?? "";
            if (name.endsWith("smoke.ts")) {
                return ok(
                    JSON.stringify(script.smoke ?? [{ task: "crew", name: "Connected", status: "PASS", detail: "" }]),
                );
            }
            const refusal = Object.entries(script.refuse ?? {}).find(([file]) => name.endsWith(file));
            return refusal ? { status: 1, stdout: refusal[1], stderr: "" } : ok("OK");
        }
        if (command === "pnpm" && args.includes("synth")) {
            const out = join(options.cwd as string, args[args.indexOf("-o") + 1] as string);
            mkdirSync(out, { recursive: true });
            writeFileSync(join(out, `${SERVICE_STACK_NAME}.template.json`), JSON.stringify({ Outputs: {} }));
            return ok();
        }
        if (command === "pnpm" && args.includes("deploy")) {
            const inCheckout = options.cwd?.includes("rollback-") ?? false;
            return script.deployFails && !inCheckout ? { status: 1, stdout: "", stderr: "boom" } : ok();
        }
        return ok(); // git, pnpm install
    };
    const freeze = new MemoryFreeze();
    const ledger = new MemoryLedger();
    ledger.good = { commit: GOOD, at: "2026-12-05T10:00:00Z", execution: "e0" };
    const notes: Array<{ subject: string; message: string }> = [];
    const logs: string[] = [];
    const aws = new Aws(REGION, exec, {});
    const ctx = runContext(config, { COMMIT_ID: COMMIT, EXECUTION_ID: "exec-1" }, (m) => void logs.push(m));
    const ssm = {
        send: async () => ({
            Parameters: [{ Name: `${config.raw.settings.prefix}CREW_API_KEY_SECRET_ARN`, Value: ARN }],
        }),
    };
    const steps = buildSteps({
        config,
        ctx,
        clients: { ssm: ssm as never, freeze: freeze as never, ledger: ledger as never },
        exec,
        aws,
    });
    const notify = steps.notify;
    steps.notify = async (subject, message) => {
        notes.push({ subject, message });
        await notify(subject, message);
    };
    return {
        steps,
        ctx,
        freeze,
        ledger,
        commands,
        notes,
        logs,
        run: () => orchestrate({ ctx, freeze, ledger, steps }),
    };
}

const failedSmoke = [
    { task: "crew", name: "one instance in service", status: "PASS", detail: "" },
    { task: "crew", name: "Connected", status: "FAIL", detail: "no Connected datapoint within 5 minutes" },
];
const cdkDeploys = (commands: Array<{ line: string; cwd?: string }>) =>
    commands.filter((c) => c.line.startsWith("pnpm exec cdk") && c.line.includes(" deploy "));

describe("MSC-8: a failed smoke check freezes the pipeline and rolls back to the last good commit", () => {
    it("MSC-8: deploys, fails the smoke check, sets the freeze flag, deploys the last good commit again and tells the topic", async () => {
        const s = scenario({ smoke: failedSmoke });
        const result = await s.run();

        expect(result.outcome).toBe("rolled-back");
        expect(result.exitCode).toBe(1);
        expect(s.freeze.record).toBeDefined();
        expect(s.freeze.record?.reason).toContain("the smoke checks failed");
        expect(JSON.stringify(s.freeze.record)).toContain(GOOD);

        // Two deploys: the commit, then the last good one from a checkout of it, with the same settings.
        const deploys = cdkDeploys(s.commands);
        expect(deploys).toHaveLength(2);
        expect(deploys[0]?.cwd).not.toContain("rollback-");
        expect(deploys[1]?.cwd).toContain(`rollback-${GOOD.slice(0, 12)}`);
        for (const d of deploys) expect(d.line).toContain(`-c crewApiKeySecretArn=${ARN}`);
        expect(
            s.commands.some((c) => c.line.includes(`git worktree add --force --detach`) && c.line.includes(GOOD)),
        ).toBe(true);

        // No rollback trigger on either deploy (MSC-18).
        for (const d of deploys) expect(d.line).not.toContain("rollback-trigger-alarm-arns");
        expect(s.logs.join("\n")).toContain("rollback triggers");
        expect(s.logs.join("\n")).toContain(": none");

        // The topic is told, and says how to unfreeze.
        const publish = s.commands.find((c) => c.line.includes("sns publish"));
        expect(publish?.line).toContain("my-shared-kiro-crew-deployment");
        expect(s.notes[0]?.message).toContain("./scripts/pipeline.sh unfreeze");
    });

    it("MSC-8: freezes before it rolls back, so a merge during the rollback cannot deploy", async () => {
        const s = scenario({ smoke: failedSmoke });
        const order: string[] = [];
        const set = s.freeze.set.bind(s.freeze);
        s.freeze.set = async (input) => {
            order.push("freeze");
            return set(input);
        };
        const rollback = s.steps.rollback;
        s.steps.rollback = async (commit, settings) => {
            order.push("rollback");
            return rollback(commit, settings);
        };
        await s.run();
        // Then the flag is set again, with what the rollback deployed.
        expect(order.slice(0, 2)).toEqual(["freeze", "rollback"]);
    });

    it("MSC-8: a failed deploy freezes and rolls back too, and never runs the smoke checks", async () => {
        const s = scenario({ deployFails: true });
        const result = await s.run();
        expect(result.outcome).toBe("rolled-back");
        expect(s.freeze.record).toBeDefined();
        expect(s.commands.some((c) => c.line.includes("pipeline/scripts/smoke.ts"))).toBe(false);
        expect(cdkDeploys(s.commands)[1]?.cwd).toContain(`rollback-${GOOD.slice(0, 12)}`);
    });

    it("MSC-8: a passing run moves the last good commit and leaves the flag alone", async () => {
        const s = scenario();
        const result = await s.run();
        expect(result.outcome).toBe("succeeded");
        expect(s.freeze.record).toBeUndefined();
        expect((await s.ledger.lastGood())?.commit).toBe(COMMIT);
        expect(cdkDeploys(s.commands)).toHaveLength(1);
    });

    it("MSC-8: a frozen pipeline deploys nothing", async () => {
        const s = scenario();
        await s.freeze.set({
            reason: "a drill",
            at: "2026-12-06T10:00:00Z",
            commit: GOOD,
            execution: "e0",
            phase: "smoke",
        } as never);
        const result = await s.run();
        expect(result.outcome).toBe("frozen");
        expect(cdkDeploys(s.commands)).toEqual([]);
    });
});

describe("EX-2: a key that was never put in the secret", () => {
    it("EX-2: refuses the run before anything deploys, freezes nothing and tells the topic the secret has no current value", async () => {
        const s = scenario({
            refuse: {
                "preflight-secret.ts": `REFUSED: the secret my-shared-kiro-crew/crew-api-key has no version marked AWSCURRENT, so it has no value the instance could read`,
            },
        });
        const result = await s.run();
        expect(result.outcome).toBe("refused");
        expect(s.freeze.record).toBeUndefined();
        expect(cdkDeploys(s.commands)).toEqual([]);
        expect(s.commands.some((c) => c.line.includes(" synth "))).toBe(false);
        expect(s.notes).toHaveLength(1);
        expect(s.notes[0]?.message).toContain("the Crew API key's secret has no current value");
        expect(s.notes[0]?.message).toContain("no version marked AWSCURRENT");
    });

    it("MSC-20: refuses the run, and nothing else, when the image is not a NitroTPM one", async () => {
        const s = scenario({
            refuse: { "preflight-image.ts": "REFUSED: the image is not an image id: run scripts/tpm-image.sh" },
        });
        const result = await s.run();
        expect(result.outcome).toBe("refused");
        expect(s.freeze.record).toBeUndefined();
        expect(s.notes[0]?.message).toContain("scripts/tpm-image.sh");
        expect(cdkDeploys(s.commands)).toEqual([]);
    });
});
