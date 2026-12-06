/**
 * The policy simulation's cases (pipeline/scripts/simulate-pipeline-policy.ts): a refusal beside every grant,
 * every role covered, the trust evaluator, and MSC-9. `./scripts/pipeline.sh simulate` asks IAM's own engine
 * (`iam simulate-custom-policy`) the same cases and needs credentials; the test here decides each case from the
 * synthesized policy documents with a small evaluator, so CI checks them without credentials, and says so.
 */
import { describe, expect, it } from "vitest";
import {
    CASES,
    type Template as CfnTemplate,
    pipelineRoleStatements,
    pipelineRoleTrust,
    ROLE_ORDER,
    type RoleCase,
    TRUST_CASES,
    trustAllows,
} from "../scripts/simulate-pipeline-policy.ts";
import { ROLE_NAMES } from "../src/names.ts";
import { synthPipeline } from "./helpers.ts";

// Without an account: the template's pseudo parameters, which the simulator resolves, as the script reads it.
const template = synthPipeline({}, null).template.toJSON() as CfnTemplate;

/** IAM's `*` and `?` in an action or a resource, as a regular expression. */
const glob = (pattern: string): RegExp =>
    new RegExp(
        `^${pattern
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".")}$`,
        "i",
    );
const matches = (patterns: unknown, value: string): boolean =>
    [patterns].flat().some((p) => glob(String(p)).test(value));

/** What the policy documents decide: allowed when a statement allows the action on the resource, and none denies it. */
function decide(roleName: string, action: string, resource: string): "allowed" | "implicitDeny" {
    const statements = pipelineRoleStatements(template, roleName);
    const hit = (effect: string) =>
        statements.some(
            (s) => s.Effect === effect && !s.Condition && matches(s.Action, action) && matches(s.Resource, resource),
        );
    return hit("Allow") && !hit("Deny") ? "allowed" : "implicitDeny";
}

describe("the policy simulation's cases", () => {
    it("cover every role, with at least as many refusals as grants for each", () => {
        for (const role of ROLE_ORDER) {
            const cases = CASES.filter((c) => c.role === role);
            const grants = cases.filter((c) => c.expected === "allowed").length;
            expect(grants, role).toBeGreaterThan(0);
            expect(cases.length - grants, role).toBeGreaterThanOrEqual(grants);
        }
        expect(ROLE_ORDER).toEqual([ROLE_NAMES.runner, ROLE_NAMES.deploy, ROLE_NAMES.smoke]);
    });

    it("put a refusal beside every grant: the same action elsewhere, or another action on the same resource", () => {
        for (const g of CASES.filter((c) => c.expected === "allowed")) {
            const beside = CASES.some(
                (c) =>
                    c.role === g.role &&
                    c.expected !== "allowed" &&
                    (c.action === g.action ||
                        c.resource === g.resource ||
                        c.action.split(":")[0] === g.action.split(":")[0]),
            );
            expect(beside, `${g.role} ${g.action} ${g.resource}`).toBe(true);
        }
    });

    it("ask only about roles and statements the template has", () => {
        for (const role of ROLE_ORDER) expect(pipelineRoleStatements(template, role).length, role).toBeGreaterThan(0);
    });

    it("hold no account id: the simulation's own is built, and `--deployed` swaps in the caller's", () => {
        const runs = new Set(JSON.stringify(CASES).match(/\d{12}/g));
        expect(runs).toEqual(new Set(["1".repeat(12)]));
    });

    it("are decided by the policy documents as each case expects", () => {
        const wrong: string[] = [];
        for (const c of CASES) {
            const got = decide(c.role, c.action, c.resource);
            if (got !== c.expected)
                wrong.push(`${c.role} ${c.action} ${c.resource}: ${got}, expected ${c.expected} (${c.why})`);
        }
        expect(wrong).toEqual([]);
    });

    it("decide trust as the stack emits it: the runner by the build service, every work role by the runner alone", () => {
        for (const c of TRUST_CASES) {
            expect(trustAllows(pipelineRoleTrust(template, c.role), c.caller), `${c.role}: ${c.why}`).toBe(c.expected);
        }
    });

    it("refuse a trust policy shape the evaluator does not understand", () => {
        const conditional = {
            Statement: [
                {
                    Effect: "Allow",
                    Action: "sts:AssumeRole",
                    Principal: { AWS: "arn:aws:iam::1:role/r" },
                    Condition: { Bool: { x: "true" } },
                },
            ],
        };
        expect(trustAllows(conditional, { kind: "role", arn: "arn:aws:iam::1:role/r" })).toBe(false);
    });
});

describe("MSC-9: the simulation shows the smoke role refused reading the instance, the secret's value and the crew's logs", () => {
    const smoke = CASES.filter((c) => c.role === ROLE_NAMES.smoke);
    const refused = (action: string, resource: RegExp): RoleCase | undefined =>
        smoke.find((c) => c.action === action && resource.test(c.resource) && c.expected === "implicitDeny");

    it("MSC-9: is refused a Session Manager shell and Run Command on the instance", () => {
        expect(refused("ssm:StartSession", /:instance\//)).toBeDefined();
        expect(refused("ssm:SendCommand", /:instance\//)).toBeDefined();
    });

    it("MSC-9: is refused the Crew API key secret's value", () => {
        expect(refused("secretsmanager:GetSecretValue", /secret:my-shared-kiro-crew\/crew-api-key-/)).toBeDefined();
    });

    it("MSC-9: is refused the events of the construct's log group, by read and by filter", () => {
        expect(refused("logs:GetLogEvents", /log-group:MySharedKiroCrew-CrewLogGroup/)).toBeDefined();
        expect(refused("logs:FilterLogEvents", /log-group:MySharedKiroCrew-CrewLogGroup/)).toBeDefined();
    });

    it("MSC-9: the policy documents refuse each of them (what IAM's engine answers when `simulate` runs)", () => {
        for (const c of smoke.filter((x) => x.why.startsWith("MSC-9"))) {
            expect(decide(c.role, c.action, c.resource), `${c.action} ${c.resource}`).toBe("implicitDeny");
        }
        expect(smoke.filter((c) => c.why.startsWith("MSC-9")).length).toBeGreaterThanOrEqual(7);
    });

    it("MSC-9: no statement of the smoke role names a Session Manager, Run Command, secret or log action", () => {
        const actions = pipelineRoleStatements(template, ROLE_NAMES.smoke).flatMap((s) => [s.Action].flat());
        expect(actions.filter((a) => /^(ssm|ssmmessages|ec2messages|secretsmanager|logs):/.test(a))).toEqual([]);
        expect(pipelineRoleStatements(template, ROLE_NAMES.smoke).filter((s) => s.Effect !== "Allow")).toEqual([]);
    });
});
