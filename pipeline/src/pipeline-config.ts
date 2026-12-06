import type { Node } from "constructs";
import { REGION } from "./names.ts";

/**
 * Deploy-time configuration of the pipeline stack: CDK context with defaults, so `cdk synth` runs
 * with no account (what the tests and CI do). The pipeline stack is deployed by hand once (the
 * bootstrap), so the settings without a default are checked by `scripts/pipeline.sh bootstrap`.
 *
 * Copied from kiro-remote. What differs: no `monitoringMinutes`, because with no rollback trigger
 * (ADR g3dkgf04) CloudFormation watches no alarm after a deploy.
 */
export interface PipelineConfig {
    /**
     * ARN of the CodeConnections connection to GitHub. A person creates it and finishes its handshake
     * in the console (CloudFormation can only create it PENDING). Empty = a placeholder ARN, for the
     * credential-free synth: the bootstrap refuses to deploy without a real one. Context:
     * `pipelineConnectionArn`.
     */
    readonly connectionArn: string;
    /** `owner/repo`. Context: `pipelineRepository`. */
    readonly repository: string;
    /** The branch whose pushes deploy. Context: `pipelineBranch`. */
    readonly branch: string;
    /** Who gets the notifications of a failed run. Empty = none subscribed. Context: `pipelineAlarmEmail`. */
    readonly alarmEmail: string;
}

/** A connection ARN that is obviously not one, built so that no 12-digit number is written to a tracked file (MSC-5). */
export const PLACEHOLDER_CONNECTION_ARN = `arn:aws:codeconnections:${REGION}:${"0".repeat(12)}:connection/00000000-0000-0000-0000-00000000000a`;

function str(node: Node, key: string, fallback: string): string {
    const v = node.tryGetContext(key) as unknown;
    if (v === undefined || v === null || String(v).trim() === "") return fallback;
    return String(v).trim();
}

export function readPipelineContext(node: Node): PipelineConfig {
    return {
        connectionArn: str(node, "pipelineConnectionArn", PLACEHOLDER_CONNECTION_ARN),
        repository: str(node, "pipelineRepository", "nikovirtala/my-shared-kiro-crew"),
        branch: str(node, "pipelineBranch", "main"),
        alarmEmail: str(node, "pipelineAlarmEmail", ""),
    };
}
