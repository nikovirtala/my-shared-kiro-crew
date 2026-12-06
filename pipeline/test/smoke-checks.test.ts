/**
 * The smoke checks against a fake account shaped like the deployed one (the stack's outputs, the group's
 * instances, their status and the Connected metric, as `describe-stacks`, `describe-auto-scaling-groups`,
 * `describe-instance-status` and `get-metric-statistics` return them), and the rule that ties them to the smoke
 * role: every AWS call a check makes is an action the role is granted, and a read-only one.
 *
 * The clock is fake: a check that waits 5 minutes takes no time here, and a metric can arrive on a given poll.
 */
import { type AwsRunner, dryRunChecks, isReadOnlyCommand, type Result, runChecks } from "@nikovirtala/deployment";
import { describe, expect, it } from "vitest";
import { CREW_CONSTRUCT_ID } from "../../src/main.ts";
import { ROLE_NAMES, SERVICE_STACK_NAME } from "../src/names.ts";
import {
    CHECKS,
    checksFor,
    groupNameOf,
    LOOKBACK_MS,
    METRIC_NAME,
    METRIC_NAMESPACE,
    POLL_INTERVAL_MS,
    POLL_TIMEOUT_MS,
} from "../src/smoke/checks.ts";
import { actionsOf, roleStatements, synthPipeline } from "./helpers.ts";

const GROUP = "MySharedKiroCrew-CrewGroupASG4B3FA415-AbCdEf";
const INSTANCE = "i-0123456789abcdef0";
const OTHER_INSTANCE = "i-0fedcba9876543210";

interface Instance {
    InstanceId: string;
    LifecycleState: string;
    HealthStatus: string;
}
interface World {
    stack: { status: string; outputs: Record<string, string> } | undefined;
    instances: Instance[] | ((poll: number) => Instance[]);
    status: Record<string, { system: string; instance: string }>;
    /** The Connected datapoints (value, minutes before the read) the read at `poll` (0 is the first) finds. */
    metric: (poll: number, nowMs: number) => Array<{ at: number; value: number }>;
}

const OUTPUTS = {
    CrewGroupName68590433: GROUP,
    CrewDataVolumeIdF9010CBE: "vol-0123456789abcdef0",
    CrewLogGroupName63A8E55A: "MySharedKiroCrew-CrewLogGroup3F3A26EE-AbCdEf",
    CrewBootstrapStatusParameterName86D7E6AB: "/MySharedKiroCrew/Crew/bootstrap-status",
};
const inService = (id = INSTANCE): Instance => ({
    InstanceId: id,
    LifecycleState: "InService",
    HealthStatus: "Healthy",
});

function healthy(): World {
    return {
        stack: { status: "CREATE_COMPLETE", outputs: OUTPUTS },
        instances: [inService()],
        status: { [INSTANCE]: { system: "ok", instance: "ok" } },
        metric: (_poll, now) => [{ at: now - 60_000, value: 1 }],
    };
}

/** A fake clock, and a runner over the world that counts its reads and records every call. */
function harness(world: World, options: { startMs?: number } = {}) {
    let now = options.startMs ?? Date.parse("2026-12-06T12:00:00Z");
    const calls: string[] = [];
    const lastArgs: Record<string, readonly string[]> = {};
    const slept: number[] = [];
    let metricReads = 0;
    let groupReads = 0;
    const aws: AwsRunner = (service, command, args = []) => {
        calls.push(`${service} ${command}`);
        lastArgs[`${service} ${command}`] = args;
        const flag = (name: string): string | undefined => args[args.indexOf(name) + 1];
        if (service === "cloudformation" && command === "describe-stacks") {
            if (!world.stack)
                throw new Error(
                    `An error occurred (ValidationError): Stack with id ${flag("--stack-name")} does not exist`,
                );
            return {
                Stacks: [
                    {
                        StackStatus: world.stack.status,
                        Outputs: Object.entries(world.stack.outputs).map(([OutputKey, OutputValue]) => ({
                            OutputKey,
                            OutputValue,
                        })),
                    },
                ],
            };
        }
        if (service === "autoscaling" && command === "describe-auto-scaling-groups") {
            expect(flag("--auto-scaling-group-names")).toBe(GROUP);
            const instances = typeof world.instances === "function" ? world.instances(groupReads) : world.instances;
            groupReads++;
            return { AutoScalingGroups: [{ AutoScalingGroupName: GROUP, Instances: instances }] };
        }
        if (service === "ec2" && command === "describe-instance-status") {
            const ids = args.slice(args.indexOf("--instance-ids") + 1).filter((a) => a.startsWith("i-"));
            return {
                InstanceStatuses: ids.flatMap((id) => {
                    const s = world.status[id];
                    return s
                        ? [
                              {
                                  InstanceId: id,
                                  SystemStatus: { Status: s.system },
                                  InstanceStatus: { Status: s.instance },
                              },
                          ]
                        : [];
                }),
            };
        }
        if (service === "cloudwatch" && command === "get-metric-statistics") {
            expect(flag("--namespace")).toBe(METRIC_NAMESPACE);
            expect(flag("--metric-name")).toBe(METRIC_NAME);
            expect(flag("--dimensions")).toBe(`Name=ConstructId,Value=${CREW_CONSTRUCT_ID}`);
            expect(Date.parse(flag("--end-time") as string)).toBe(now);
            const points = world.metric(metricReads, now);
            metricReads++;
            return {
                Datapoints: points.map((p) => ({
                    Timestamp: new Date(p.at).toISOString(),
                    Minimum: p.value,
                    Unit: "None",
                })),
            };
        }
        throw new Error(`unexpected call: ${service} ${command}`);
    };
    const polling = {
        intervalMs: POLL_INTERVAL_MS,
        timeoutMs: POLL_TIMEOUT_MS,
        sleep: async (ms: number) => {
            slept.push(ms);
            now += ms;
        },
    };
    const run = (): Promise<Result[]> => runChecks(checksFor(polling), { aws, now: () => new Date(now) });
    return { run, calls, lastArgs, slept, reads: () => ({ metric: metricReads, group: groupReads }), clock: () => now };
}

const statusOf = (results: readonly Result[], name: string): Result[] => results.filter((r) => r.name === name);
const only = (results: readonly Result[], name: string): Result => {
    const found = statusOf(results, name);
    expect(found, name).toHaveLength(1);
    return found[0] as Result;
};

describe("the stack's outputs", () => {
    it("name the group by the construct's output, which has a hash after its name", () => {
        expect(groupNameOf(OUTPUTS)).toBe(GROUP);
        expect(groupNameOf({ SomethingElse: "x" })).toBeUndefined();
        expect(groupNameOf({ CrewGroupNameXYZ: "x" })).toBeUndefined();
    });

    it("fail the stack check, and every check that needs it, when there is no stack or no group name", async () => {
        for (const stack of [
            undefined,
            { status: "CREATE_COMPLETE", outputs: {} },
            { status: "UPDATE_ROLLBACK_COMPLETE", outputs: OUTPUTS },
        ]) {
            const results = await harness({ ...healthy(), stack }).run();
            expect(only(results, "the stack is deployed and has its outputs").status).toBe("FAIL");
            for (const name of ["one instance in service", "instance status", "Connected"]) {
                if (stack?.status === "UPDATE_ROLLBACK_COMPLETE") continue; // outputs are there: the stack check alone reports it
                expect(only(results, name).status, name).toBe("FAIL");
            }
        }
    });

    it("do not make a missing stack wait 5 minutes", async () => {
        const h = harness({ ...healthy(), stack: undefined });
        await h.run();
        expect(h.slept).toEqual([]);
    });
});

describe("MSC-10: one instance in service", () => {
    const NAME = "one instance in service";

    it("MSC-10: PASSes with exactly one InService, Healthy instance", async () => {
        const results = await harness(healthy()).run();
        expect(only(results, NAME)).toMatchObject({ status: "PASS", detail: expect.stringContaining(INSTANCE) });
    });

    it("MSC-10: FAILs with two instances in service", async () => {
        const world = { ...healthy(), instances: [inService(), inService(OTHER_INSTANCE)] };
        const h = harness(world);
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("FAIL");
        expect(result.detail).toContain("2 in service, expected 1");
        expect(h.slept, "a second instance is not waited for").toEqual([]);
    });

    it("MSC-10: FAILs, after 5 minutes of looking, when no instance is in service", async () => {
        const world = { ...healthy(), instances: [] as Instance[] };
        const h = harness(world);
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("FAIL");
        expect(result.detail).toContain("the group has no instance");
        expect(result.detail).toContain("5 minutes");
    });

    it("MSC-10: does not count an InService instance that is Unhealthy, nor a Pending one", async () => {
        const world = {
            ...healthy(),
            instances: [
                { InstanceId: INSTANCE, LifecycleState: "InService", HealthStatus: "Unhealthy" },
                { InstanceId: OTHER_INSTANCE, LifecycleState: "Pending", HealthStatus: "Healthy" },
            ],
        };
        const result = only(await harness(world).run(), NAME);
        expect(result.status).toBe("FAIL");
        expect(result.detail).toContain("Pending/Healthy");
    });

    it("MSC-10: PASSes when the replacement comes into service on a later read (an upgrade), and polls every 30 seconds", async () => {
        const world = { ...healthy(), instances: (poll: number) => (poll < 3 ? [] : [inService()]) };
        const h = harness(world);
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("PASS");
        expect(h.slept.slice(0, 3)).toEqual([30_000, 30_000, 30_000]);
    });
});

describe("MSC-17: instance status", () => {
    const NAME = "instance status";
    const statusWorld = (system: string, instance: string): World => ({
        ...healthy(),
        status: { [INSTANCE]: { system, instance } },
    });

    it("MSC-17: PASSes when the system and instance status are ok", async () => {
        expect(only(await harness(statusWorld("ok", "ok")).run(), NAME).status).toBe("PASS");
    });

    it("MSC-17: reports `initializing` as INFO, never as a failure", async () => {
        expect(only(await harness(statusWorld("initializing", "initializing")).run(), NAME).status).toBe("INFO");
        expect(only(await harness(statusWorld("ok", "initializing")).run(), NAME).status).toBe("INFO");
    });

    it("MSC-17: reports `insufficient-data` as INFO, never as a failure", async () => {
        expect(only(await harness(statusWorld("insufficient-data", "insufficient-data")).run(), NAME).status).toBe(
            "INFO",
        );
        expect(only(await harness(statusWorld("ok", "insufficient-data")).run(), NAME).status).toBe("INFO");
    });

    it("MSC-17: FAILs when either status is impaired, even when the other is initializing", async () => {
        for (const [system, instance] of [
            ["impaired", "ok"],
            ["ok", "impaired"],
            ["initializing", "impaired"],
        ] as const) {
            expect(only(await harness(statusWorld(system, instance)).run(), NAME).status, `${system}/${instance}`).toBe(
                "FAIL",
            );
        }
    });

    it("MSC-17: FAILs on a status it does not know, and when EC2 has none", async () => {
        expect(only(await harness(statusWorld("ok", "not-applicable")).run(), NAME).status).toBe("FAIL");
        expect(only(await harness({ ...healthy(), status: {} }).run(), NAME).status).toBe("FAIL");
    });

    it("MSC-17: is INFO, not a failure, while no instance is in service (the check before it says so)", async () => {
        const result = only(await harness({ ...healthy(), instances: [] as Instance[] }).run(), NAME);
        expect(result.status).toBe("INFO");
    });
});

describe("MSC-11: Connected", () => {
    const NAME = "Connected";
    const at = (now: number, minutesAgo: number): number => now - minutesAgo * 60_000;

    it("MSC-11: PASSes at once on a datapoint of 1", async () => {
        const h = harness(healthy());
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("PASS");
        expect(h.reads().metric).toBe(1);
    });

    it("MSC-11: PASSes when the datapoint of 1 arrives on the third poll, after two reads that find none", async () => {
        const world: World = { ...healthy(), metric: (poll, now) => (poll < 2 ? [] : [{ at: at(now, 1), value: 1 }]) };
        const h = harness(world);
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("PASS");
        expect(h.reads().metric).toBe(3);
        // Two waits of 30 seconds between the three reads; the group check polls on its own and finds an instance at once.
        expect(h.slept).toEqual([30_000, 30_000]);
    });

    it("MSC-11: PASSes when the crew is still at 0 on the first reads and connects on the fourth (a new instance installing)", async () => {
        const world: World = { ...healthy(), metric: (poll, now) => [{ at: at(now, 1), value: poll < 3 ? 0 : 1 }] };
        const h = harness(world);
        expect(only(await h.run(), NAME).status).toBe("PASS");
        expect(h.reads().metric).toBe(4);
    });

    it("MSC-11: FAILs when no datapoint arrives within 5 minutes, after 11 reads 30 seconds apart", async () => {
        const world: World = { ...healthy(), metric: () => [] };
        const h = harness(world);
        const start = h.clock();
        const result = only(await h.run(), NAME);
        expect(result.status).toBe("FAIL");
        expect(result.detail).toBe("no Connected datapoint within 5 minutes");
        expect(h.reads().metric).toBe(11);
        expect(h.clock() - start).toBe(5 * 60_000);
    });

    it("MSC-11: FAILs on a datapoint of 0 that stays 0 for 5 minutes", async () => {
        const world: World = { ...healthy(), metric: (_poll, now) => [{ at: at(now, 1), value: 0 }] };
        const result = only(await harness(world).run(), NAME);
        expect(result.status).toBe("FAIL");
        expect(result.detail).toBe("the latest Connected datapoint is 0 within 5 minutes");
    });

    it("MSC-11: judges by the newest datapoint: a 1 followed by a 0 is a FAIL, a 0 followed by a 1 a PASS", async () => {
        const oneThenZero: World = {
            ...healthy(),
            metric: (_poll, now) => [
                { at: at(now, 2), value: 1 },
                { at: at(now, 1), value: 0 },
            ],
        };
        expect(only(await harness(oneThenZero).run(), NAME).status).toBe("FAIL");
        const zeroThenOne: World = {
            ...healthy(),
            metric: (_poll, now) => [
                { at: at(now, 1), value: 1 },
                { at: at(now, 2), value: 0 },
            ],
        };
        expect(only(await harness(zeroThenOne).run(), NAME).status).toBe("PASS");
    });

    it("MSC-11: reads from two minutes before the check began, so the previous instance's old datapoints do not count", async () => {
        expect(LOOKBACK_MS).toBe(2 * 60_000);
        const starts: number[] = [];
        const world: World = {
            ...healthy(),
            metric: (_poll, now) => {
                starts.push(now);
                return [];
            },
        };
        const h = harness(world);
        const t0 = h.clock();
        await h.run();
        expect(starts[0]).toBe(t0);
    });

    it("MSC-11: asks for the Minimum over 60-second periods of KiroCrewHost's Connected, dimension ConstructId = the construct's id", async () => {
        const h = harness({ ...healthy(), metric: () => [] });
        await h.run();
        const args = h.lastArgs["cloudwatch get-metric-statistics"] ?? [];
        const flag = (name: string): string | undefined => args[args.indexOf(name) + 1];
        expect(flag("--namespace")).toBe("KiroCrewHost");
        expect(flag("--metric-name")).toBe("Connected");
        expect(flag("--dimensions")).toBe("Name=ConstructId,Value=Crew");
        expect(flag("--statistics")).toBe("Minimum");
        expect(flag("--period")).toBe("60");
        expect(h.calls.filter((c) => c === "cloudwatch get-metric-statistics")).toHaveLength(11);
    });
});

describe("every check", () => {
    it("MSC-9: makes only read-only calls the smoke role is granted", async () => {
        const h = harness(healthy());
        await h.run();
        const iam: Record<string, string> = {
            "cloudformation describe-stacks": "cloudformation:DescribeStacks",
            "autoscaling describe-auto-scaling-groups": "autoscaling:DescribeAutoScalingGroups",
            "ec2 describe-instance-status": "ec2:DescribeInstanceStatus",
            "cloudwatch get-metric-statistics": "cloudwatch:GetMetricStatistics",
        };
        const granted = actionsOf(roleStatements(synthPipeline().template, ROLE_NAMES.smoke));
        const used = [...new Set(h.calls)];
        expect(used.sort()).toEqual(Object.keys(iam).sort());
        for (const call of used) {
            const [service, command] = call.split(" ") as [string, string];
            expect(isReadOnlyCommand(service, command), call).toBe(true);
            expect(granted, call).toContain(iam[call]);
        }
        // ... and the role grants nothing the checks do not call.
        expect([...granted].sort()).toEqual(Object.values(iam).sort());
    });

    it("lists its checks under one task, with the real polling of 30 seconds for 5 minutes", () => {
        // `toContain` each, not equality: the freeze drill in docs/setup.md pushes one more check, and the commit that
        // does must pass `pnpm check`.
        const names = CHECKS.map((c) => c.name);
        for (const name of [
            "the stack is deployed and has its outputs",
            "one instance in service",
            "instance status",
            "Connected",
        ]) {
            expect(names).toContain(name);
        }
        expect(CHECKS.every((c) => c.task === "crew")).toBe(true);
        expect(POLL_INTERVAL_MS).toBe(30_000);
        expect(POLL_TIMEOUT_MS).toBe(300_000);
    });

    it("plan their calls in a dry run, every one read-only, and wait for nothing", async () => {
        const planned = await dryRunChecks(CHECKS);
        const calls = planned.flatMap((p) => p.calls);
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((c) => c.readOnly)).toBe(true);
        expect(calls[0]?.call).toBe(`aws cloudformation describe-stacks --stack-name ${SERVICE_STACK_NAME}`);
    });
});
