/**
 * The smoke checks of MySharedKiroCrew: what every deploy should show (design, "Smoke checks"). They run in
 * the pipeline as the smoke role, which can read the stack, the Auto Scaling group, instance status and
 * CloudWatch metrics, and nothing on the instance: no Session Manager, no Run Command, no secret value, no
 * log event (pipeline-stack.ts, `smokeStatements`).
 *
 *   one instance in service  exactly one `InService`, `Healthy` instance (MSC-10)
 *   instance status          system and instance status `ok`: PASS; `initializing` or `insufficient-data`: INFO;
 *                            `impaired`: FAIL (MSC-17)
 *   Connected                a `Connected` datapoint of 1, polled every 30 seconds for up to 5 minutes (MSC-11)
 *
 * The group's update completes only on the new instance's success signal, which the bootstrap sends once the
 * relay lease is connected. These checks are the second proof, and they poll where an upgrade's replacement
 * (the old instance gone, the new one installing) must be told from a broken crew: an instance still
 * installing is not a failure until the 5 minutes have passed (task 2.1).
 *
 * Every AWS call goes through the package's read-only runner, so a check cannot change anything even when
 * its role could; `test/smoke-checks.test.ts` fails when a call is not in the smoke role.
 */
import {
    type AwsRunner,
    type CheckContext,
    describeStack,
    isHealthyStackStatus,
    type SmokeCheck,
} from "@nikovirtala/deployment";
import { CREW_CONSTRUCT_ID } from "../../../src/main.ts";
import { SERVICE_STACK_NAME } from "../names.ts";

/** The namespace and metric the construct publishes (cdk-shared-kiro-crew-host: `Connected`, dimension `ConstructId`). */
export const METRIC_NAMESPACE = "KiroCrewHost";
export const METRIC_NAME = "Connected";

/** How the Connected check waits (MSC-11): a read every 30 seconds, for 5 minutes. */
export const POLL_INTERVAL_MS = 30_000;
export const POLL_TIMEOUT_MS = 5 * 60_000;

/**
 * How far before its start the Connected check reads. The metric has one datapoint a minute and takes a
 * little to show up, so the newest datapoint of a healthy crew is up to about two minutes old. A longer look
 * back would let the previous instance's last datapoints count for the new one: the dimension names the
 * construct, not the instance.
 */
export const LOOKBACK_MS = 2 * 60_000;

const TASK = "crew";

export interface Polling {
    /** Waits. Default: a timer. A test replaces it, and the clock it reads. */
    readonly sleep: (ms: number) => Promise<void>;
    readonly intervalMs: number;
    readonly timeoutMs: number;
}

const DEFAULT_POLLING: Polling = {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    intervalMs: POLL_INTERVAL_MS,
    timeoutMs: POLL_TIMEOUT_MS,
};

/** What one read of a polled check found: done with a verdict, or not yet, with what to say if time runs out. */
type Reading = { done: true } | { done: false; detail: string };

/**
 * Reads until a reading is done, or until `timeoutMs` have passed on the check's clock: the first read at once,
 * then one every `intervalMs`, the last at the timeout. Returns the last reading's detail when time ran out.
 */
async function poll(ctx: CheckContext, polling: Polling, read: () => Reading): Promise<string | undefined> {
    const start = ctx.now().getTime();
    for (;;) {
        const reading = read();
        if (reading.done) return undefined;
        const elapsed = ctx.now().getTime() - start;
        if (elapsed >= polling.timeoutMs) return reading.detail;
        await polling.sleep(Math.min(polling.intervalMs, polling.timeoutMs - elapsed));
    }
}

const minutes = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

/** The group's name, from the stack's outputs: the construct names its outputs `<id>GroupName<hash>`. */
export function groupNameOf(outputs: Readonly<Record<string, string>>): string | undefined {
    const key = Object.keys(outputs).find((k) => new RegExp(`^${CREW_CONSTRUCT_ID}GroupName[0-9A-F]{8}$`).test(k));
    return key === undefined ? undefined : outputs[key];
}

/** The group's name, or a FAIL for the check and undefined. */
function groupName(ctx: CheckContext, name: string): string | undefined {
    const stack = describeStack(ctx.aws, SERVICE_STACK_NAME);
    const group = stack ? groupNameOf(stack.outputs) : undefined;
    if (group === undefined) {
        ctx.add(TASK, name, "FAIL", stack ? "the stack has no group name output" : `no stack ${SERVICE_STACK_NAME}`);
    }
    return group;
}

interface GroupInstance {
    readonly InstanceId: string;
    readonly LifecycleState: string;
    readonly HealthStatus: string;
}

/** The group's instances, as Auto Scaling lists them. */
export function groupInstances(aws: AwsRunner, group: string): GroupInstance[] {
    const res = aws("autoscaling", "describe-auto-scaling-groups", ["--auto-scaling-group-names", group]) as
        | { AutoScalingGroups?: Array<{ Instances?: GroupInstance[] }> }
        | undefined;
    return res?.AutoScalingGroups?.[0]?.Instances ?? [];
}

const inService = (instances: readonly GroupInstance[]): GroupInstance[] =>
    instances.filter((i) => i.LifecycleState === "InService" && i.HealthStatus === "Healthy");

const describeInstances = (instances: readonly GroupInstance[]): string =>
    instances.length === 0
        ? "the group has no instance"
        : instances.map((i) => `${i.InstanceId} ${i.LifecycleState}/${i.HealthStatus}`).join(", ");

export function checksFor(polling: Polling = DEFAULT_POLLING): SmokeCheck[] {
    return [
        {
            task: TASK,
            name: "the stack is deployed and has its outputs",
            run: (ctx) => {
                const name = "the stack is deployed and has its outputs";
                const stack = describeStack(ctx.aws, SERVICE_STACK_NAME);
                if (!stack) return ctx.add(TASK, name, "FAIL", `no stack ${SERVICE_STACK_NAME}`);
                if (!isHealthyStackStatus(stack.status)) return ctx.add(TASK, name, "FAIL", stack.status);
                if (groupNameOf(stack.outputs) === undefined)
                    return ctx.add(TASK, name, "FAIL", "the stack has no group name output");
                ctx.add(TASK, name, "PASS", stack.status);
            },
        },
        {
            // MSC-10. A group with no instance yet is waited for, as the Connected check waits: an upgrade has a
            // moment with none. More than one is never waited for.
            task: TASK,
            name: "one instance in service",
            run: async (ctx) => {
                const name = "one instance in service";
                const group = groupName(ctx, name);
                if (group === undefined) return;
                let seen: GroupInstance[] = [];
                const readOnce = (): Reading => {
                    seen = groupInstances(ctx.aws, group);
                    const ready = inService(seen);
                    if (ready.length === 1) return { done: true };
                    if (ready.length > 1) return { done: true };
                    return { done: false, detail: `none in service: ${describeInstances(seen)}` };
                };
                const timedOut = await poll(ctx, polling, readOnce);
                const ready = inService(seen);
                if (timedOut !== undefined)
                    return ctx.add(TASK, name, "FAIL", `${timedOut}, after ${minutes(polling.timeoutMs)}`);
                if (ready.length === 1) return ctx.add(TASK, name, "PASS", describeInstances(ready));
                ctx.add(TASK, name, "FAIL", `${ready.length} in service, expected 1: ${describeInstances(seen)}`);
            },
        },
        {
            // MSC-17.
            task: TASK,
            name: "instance status",
            run: (ctx) => {
                const name = "instance status";
                const group = groupName(ctx, name);
                if (group === undefined) return;
                const ready = inService(groupInstances(ctx.aws, group));
                if (ready.length === 0)
                    return ctx.add(TASK, name, "INFO", "no instance in service to read the status of");
                const res = ctx.aws("ec2", "describe-instance-status", [
                    "--instance-ids",
                    ...ready.map((i) => i.InstanceId),
                    "--include-all-instances",
                ]) as
                    | {
                          InstanceStatuses?: Array<{
                              InstanceId: string;
                              SystemStatus?: { Status?: string };
                              InstanceStatus?: { Status?: string };
                          }>;
                      }
                    | undefined;
                const statuses = res?.InstanceStatuses ?? [];
                if (statuses.length === 0) return ctx.add(TASK, name, "FAIL", "EC2 has no status for the instance");
                for (const s of statuses) {
                    const system = s.SystemStatus?.Status ?? "missing";
                    const instance = s.InstanceStatus?.Status ?? "missing";
                    const detail = `${s.InstanceId}: system ${system}, instance ${instance}`;
                    if (system === "impaired" || instance === "impaired") ctx.add(TASK, name, "FAIL", detail);
                    else if (system === "ok" && instance === "ok") ctx.add(TASK, name, "PASS", detail);
                    else if (isWaiting(system, instance)) ctx.add(TASK, name, "INFO", detail);
                    else ctx.add(TASK, name, "FAIL", `${detail} (not a status the check knows)`);
                }
            },
        },
        {
            // MSC-11.
            task: TASK,
            name: "Connected",
            run: async (ctx) => {
                const name = "Connected";
                // No stack, no wait: a deploy that left nothing would otherwise be polled for 5 minutes.
                if (groupName(ctx, name) === undefined) return;
                const started = ctx.now();
                let latest: { at: number; value: number } | undefined;
                const readOnce = (): Reading => {
                    const end = ctx.now();
                    const res = ctx.aws("cloudwatch", "get-metric-statistics", [
                        "--namespace",
                        METRIC_NAMESPACE,
                        "--metric-name",
                        METRIC_NAME,
                        "--dimensions",
                        `Name=ConstructId,Value=${CREW_CONSTRUCT_ID}`,
                        "--start-time",
                        new Date(started.getTime() - LOOKBACK_MS).toISOString(),
                        "--end-time",
                        end.toISOString(),
                        "--period",
                        "60",
                        "--statistics",
                        "Minimum",
                    ]) as { Datapoints?: Array<{ Timestamp: string; Minimum?: number }> } | undefined;
                    const points = (res?.Datapoints ?? [])
                        .filter((p) => typeof p.Minimum === "number")
                        .map((p) => ({ at: Date.parse(p.Timestamp), value: p.Minimum as number }))
                        .sort((a, b) => a.at - b.at);
                    latest = points.at(-1);
                    if (latest !== undefined && latest.value >= 1) return { done: true };
                    return {
                        done: false,
                        detail:
                            latest === undefined
                                ? `no ${METRIC_NAME} datapoint`
                                : `the latest ${METRIC_NAME} datapoint is ${latest.value}`,
                    };
                };
                const timedOut = await poll(ctx, polling, readOnce);
                if (timedOut === undefined) return ctx.add(TASK, name, "PASS", `${METRIC_NAME} is 1`);
                ctx.add(TASK, name, "FAIL", `${timedOut} within ${minutes(polling.timeoutMs)}`);
            },
        },
    ];
}

/** At least one of the two statuses is `initializing` or `insufficient-data`, and neither is anything else but `ok`. */
function isWaiting(system: string, instance: string): boolean {
    const waiting = new Set(["initializing", "insufficient-data"]);
    const known = new Set(["ok", ...waiting]);
    return known.has(system) && known.has(instance) && (waiting.has(system) || waiting.has(instance));
}

export const CHECKS: SmokeCheck[] = checksFor();
