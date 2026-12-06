#!/usr/bin/env node
/**
 * The pipeline's own CDK app: MySharedKiroCrewPipelineStack only. The crew's app (src/main.ts) never
 * includes it, so the pipeline's deploys of the crew never touch the pipeline. Deployed by hand once
 * with `./scripts/pipeline.sh bootstrap` (docs/pipeline.md), and never by the pipeline itself.
 */
import { App } from "aws-cdk-lib";
import { PIPELINE_STACK_NAME, REGION } from "../src/names.ts";
import { readPipelineContext } from "../src/pipeline-config.ts";
import { PipelineStack } from "../src/pipeline-stack.ts";

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;
new PipelineStack(app, PIPELINE_STACK_NAME, {
    // The region is fixed: the ledger, the flag and the settings must be where deploy.toml says.
    env: account ? { account, region: REGION } : { region: REGION },
    config: readPipelineContext(app.node),
});
app.synth();
