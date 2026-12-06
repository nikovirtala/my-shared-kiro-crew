import { REGION, STACK_NAME } from "../../src/main.ts";

/**
 * The names shared by the pipeline stack (`pipeline-stack.ts`), the deploy run (`deploy.toml` at the
 * repository root, read by `@nikovirtala/deployment`), the smoke checks, the preflights and the policy
 * simulator. One place, so a rename is one edit, and `test/names.test.ts` fails when deploy.toml says
 * otherwise.
 *
 * The pipeline lives in its own CDK app and stack, apart from the crew's stack, so a deploy of the crew
 * never touches it and destroying the crew never takes the pipeline, its ledger or its settings with it.
 * Every name here is therefore fixed: the crew's resources are reached by name, never by reference.
 *
 * Copied from kiro-remote's packages/pipeline/src/names.ts (docs/pipeline.md names the commit). What differs:
 * the Region and the service stack's name come from src/main.ts, there is no DNS stack, and the crew's one
 * secret is named by SECRET_NAME.
 */
export { REGION };
export const PIPELINE_STACK_NAME = "MySharedKiroCrewPipelineStack";
/** The crew's stack: the one stack the pipeline deploys. */
export const SERVICE_STACK_NAME = STACK_NAME;
export const PIPELINE_NAME = "my-shared-kiro-crew-deploy";
export const BUILD_PROJECT_NAME = "my-shared-kiro-crew-deploy-run";

/** The ledger: deployment task results, the runs and the last good commit. */
export const LEDGER_TABLE_NAME = "my-shared-kiro-crew-deployment-ledger";
/** The freeze flag. Absent = not frozen. */
export const FREEZE_PARAMETER = "/my-shared-kiro-crew/deployment/frozen";
/** The crew's non-secret deploy settings, one parameter per deploy.env key. */
export const SETTINGS_PREFIX = "/my-shared-kiro-crew/deployment/settings/";
/** Where a failed run says what failed. The crew stack's own alarm topic is another topic: it reports the crew, this one the pipeline. */
export const NOTIFY_TOPIC_NAME = "my-shared-kiro-crew-deployment";
/** The secret with a GitHub token that may write deployments (fine-grained, Deployments: write, this repository only). */
export const GITHUB_TOKEN_SECRET = "my-shared-kiro-crew/deployment/github-token";

export const ROLE_NAMES = {
    /** The build's service role. It deploys nothing and reads no data: it assumes the roles below. */
    runner: "my-shared-kiro-crew-deployment-runner",
    /** Assumed by the runner for `cdk deploy`: it may assume the CDK bootstrap roles and read what the preflights check. */
    deploy: "my-shared-kiro-crew-deployment-deploy",
    /** Assumed for the smoke checks: it reads the group, its instance's status, the stack's outputs and metrics, and nothing on the instance. */
    smoke: "my-shared-kiro-crew-deployment-smoke",
} as const;

/** Every deployment task runs as a role of this prefix, declared by the task (`tasks/`). */
export const TASK_ROLE_PREFIX = "my-shared-kiro-crew-deployment-task-";

/** The CDK bootstrap qualifier of the account (`cdk bootstrap` default). */
export const CDK_QUALIFIER = "hnb659fds";

/**
 * The Crew API key's secret, by name (docs/setup.md creates it). The `CREW_API_KEY_SECRET_ARN` setting must
 * name this secret (deploy.toml's pattern), so the deploy role may describe this name and no other, and the
 * preflight reads it by name.
 */
export const SECRET_NAME = "my-shared-kiro-crew/crew-api-key";
