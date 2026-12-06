import { join } from "node:path";
import { loadConfig } from "@nikovirtala/deployment";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { FAKE_ACCOUNT } from "../../test/template.ts";
import { PIPELINE_STACK_NAME, REGION } from "../src/names.ts";
import { readPipelineContext } from "../src/pipeline-config.ts";
import { PipelineStack } from "../src/pipeline-stack.ts";

/** The repository's root, where deploy.toml, deploy.env.example and docs/ are. */
export const ROOT = join(import.meta.dirname, "..", "..");

/** deploy.toml as @nikovirtala/deployment reads it. */
export const config = loadConfig(join(ROOT, "deploy.toml"));

export { FAKE_ACCOUNT };

/** The pipeline stack with a fake account (no 12-digit number is written to a tracked file: MSC-5). */
export function synthPipeline(context: Record<string, string> = {}, account: string | null = FAKE_ACCOUNT) {
    const app = new App({ context });
    const stack = new PipelineStack(app, PIPELINE_STACK_NAME, {
        env: account ? { account, region: REGION } : { region: REGION },
        config: readPipelineContext(app.node),
    });
    return { app, stack, template: Template.fromStack(stack) };
}

export type Statement = { Sid?: string; Effect?: string; Action: string | string[]; Resource: unknown };

/** A role's statements: its inline policy and every policy attached to it. */
export function roleStatements(template: Template, roleName: string): Statement[] {
    const [id, role] =
        Object.entries(template.findResources("AWS::IAM::Role", { Properties: { RoleName: roleName } }))[0] ?? [];
    if (!id || !role) throw new Error(`no role ${roleName}`);
    const inline = (
        (role.Properties as { Policies?: Array<{ PolicyDocument: { Statement: Statement[] } }> }).Policies ?? []
    ).flatMap((p) => p.PolicyDocument.Statement);
    const attached = Object.values(template.findResources("AWS::IAM::Policy"))
        .filter((p) => (p.Properties as { Roles: Array<{ Ref: string }> }).Roles.some((r) => r.Ref === id))
        .flatMap((p) => (p.Properties as { PolicyDocument: { Statement: Statement[] } }).PolicyDocument.Statement);
    return [...inline, ...attached];
}

export const actionsOf = (statements: Statement[]): string[] => statements.flatMap((s) => [s.Action].flat());
