/**
 * docs/setup.md (MSC-13): every step only a person can do, each with what they should see, checked against the
 * design's list and against the names the pipeline uses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CREW_CONSTRUCT_ID, STACK_NAME } from "../../src/main.ts";
import { synth } from "../../test/template.ts";
import {
    BUILD_PROJECT_NAME,
    GITHUB_TOKEN_SECRET,
    PIPELINE_NAME,
    PIPELINE_STACK_NAME,
    SECRET_NAME,
} from "../src/names.ts";
import { ROOT } from "./helpers.ts";

const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");
const setup = read("docs/setup.md");
const pipelineDoc = read("docs/pipeline.md");
const design = read("docs/design/my-shared-crew.md");

/** The design's checklist: the numbered list under "Steps only a person can do". */
const designSteps = ((design.split("### Steps only a person can do")[1] ?? "").split("\n## ")[0] ?? "")
    .split("\n")
    .flatMap((line) => {
        const m = /^(\d+)\. (.*)$/.exec(line);
        return m ? [{ n: Number(m[1]), text: m[2] as string }] : [];
    });

/** The guide's steps: the text of each `## Step N: ...` section. */
const sections = setup
    .split(/\n(?=## )/)
    .filter((s) => s.startsWith("## Step"))
    .map((s) => ({ title: s.split("\n")[0] as string, body: s }));

describe("MSC-13: docs/setup.md lists every step only a person can do, each with what they should see", () => {
    it("MSC-13: the design's list has the thirteen steps this guide is checked against", () => {
        expect(designSteps.map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    });

    it("MSC-13: names every step of the design's list, in the section that does it", () => {
        for (const step of designSteps) {
            expect(
                sections.some((s) => new RegExp(`design step ${step.n}\\b`).test(s.title)),
                `design step ${step.n}: ${step.text}`,
            ).toBe(true);
        }
    });

    it("MSC-13: gives each step what the person should see", () => {
        expect(sections.length).toBeGreaterThanOrEqual(designSteps.length);
        for (const s of sections) expect(s.body, s.title).toMatch(/\*\*You should see\*\*/);
    });

    it("MSC-13: runs the design's steps in an order that works: the connection and the settings before the bootstrap", () => {
        // Positions in the commands the guide has you run, in the order it has you run them.
        const commands = [...setup.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
        const at = (needle: string): number => {
            // The freeze drill's unfreeze is the last one; the failed-first-deploy recovery has an earlier one.
            const found = needle.endsWith("unfreeze") ? commands.lastIndexOf(needle) : commands.indexOf(needle);
            expect(found, needle).toBeGreaterThanOrEqual(0);
            return found;
        };
        const order = [
            "describe-instance-type-offerings",
            "./scripts/tpm-image.sh",
            "aws codeconnections create-connection",
            "./scripts/pipeline.sh settings",
            "./scripts/pipeline.sh simulate\n",
            "./scripts/pipeline.sh bootstrap",
            "./scripts/pipeline.sh simulate --deployed",
            "bootstrap-status",
            "./scripts/pipeline.sh unfreeze",
        ].map(at);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it("MSC-13: has each command and console path the prompt's list needs", () => {
        for (const needle of [
            "describe-instance-type-offerings", // the Availability Zone check for m9g.large
            "Name=instance-type,Values=m9g.large",
            "./scripts/tpm-image.sh",
            "MACHINE_IMAGE_ID",
            "aws secretsmanager create-secret",
            "Other hosts",
            "Controls",
            "Users",
            "aws codeconnections create-connection",
            "Update pending connection",
            "Fine-grained tokens",
            "Deployments: Read and write",
            "./scripts/pipeline.sh settings",
            "./scripts/pipeline.sh simulate",
            "./scripts/pipeline.sh bootstrap",
            "./scripts/pipeline.sh simulate --deployed",
            "Confirm subscription",
            "Shared Kiro Crew alarms",
            "Release change",
            "/aws/codebuild/my-shared-kiro-crew-deploy-run",
            "Healthy",
            "Connected",
            "crew switcher",
            "./scripts/pipeline.sh unfreeze",
        ]) {
            expect(setup, needle).toContain(needle);
        }
    });

    it("MSC-13 (MSC-14): puts the key in the secret without a history entry or a command line argument", () => {
        expect(setup).toContain("read -rs");
        // zsh reads `read -p` as "from the coprocess": the prompt is a printf of its own, for zsh and bash alike.
        expect(setup).not.toMatch(/^[^`\n]*\bread\s+(?:-\w+\s+)*-\w*p\b/m);
        const argument = /--secret-string\s+(?!file:\/\/\/dev\/stdin)\S+/;
        expect(setup.match(argument), "a secret value must not be an argument").toBeNull();
        expect(setup).toContain("--secret-string file:///dev/stdin");
        expect(setup).toContain("unset CREW_API_KEY");
        expect(setup).toContain("unset GITHUB_TOKEN");
        // Neither the secret's value nor a shell variable that holds it is ever read back.
        expect(setup).not.toContain("get-secret-value");
    });

    it("MSC-13: uses the names the pipeline uses", () => {
        for (const name of [
            SECRET_NAME,
            GITHUB_TOKEN_SECRET,
            PIPELINE_NAME,
            PIPELINE_STACK_NAME,
            BUILD_PROJECT_NAME,
            "eu-west-1c",
        ]) {
            expect(setup, name).toContain(name);
        }
        expect(setup).toContain(`/${STACK_NAME}/${CREW_CONSTRUCT_ID}/bootstrap-status`);
        expect(setup).toMatch(/connected: <Kiro Crew version> <time>/);
    });

    it("MSC-13: says where the reason is after a failed first create, and cleans up the volume it leaves", () => {
        const step = sections.find((s) => /^## Step 13\b/.test(s.title))?.body ?? "";
        const failure = step.slice(step.indexOf("If the first deploy fails"));
        expect(failure).toContain("bootstrap-status parameter");
        expect(failure).toMatch(/parameter is gone/);
        // The log group, by the prefix the synthesized template gives it, and its two streams.
        const template = synth().template.toJSON() as { Resources: Record<string, { Type: string }> };
        const logGroupId = Object.keys(template.Resources).find(
            (k) => template.Resources[k]?.Type === "AWS::Logs::LogGroup",
        );
        expect(logGroupId).toBe(`${CREW_CONSTRUCT_ID}LogGroup3F3A26EE`);
        const prefix = `${STACK_NAME}-${CREW_CONSTRUCT_ID}LogGroup`;
        expect(failure).toContain(`--log-group-name-prefix ${prefix}`);
        // The stream the construct's bootstrap writes its reason to before it signals (CH-41 there), then the
        // streams the CloudWatch agent ships once it has started.
        expect(failure).toContain("<instance id>/failure");
        expect(failure).toContain("ends_with(logStreamName, '/failure')");
        expect(failure).toContain("<instance id>/bootstrap");
        expect(failure).toContain("<instance id>/gateway");
        expect(failure).toContain("describe-log-streams");
        expect(failure).toContain("--limit 50");
        expect(failure).toMatch(/never reached its failure step/);
        expect(failure).toContain("describe-stack-events");
        // A failed update keeps the parameter.
        expect(failure).toMatch(/failed update[^.]*the stack and the parameter stay/);
        // The empty data volume: found by the construct's tag, checked available, then deleted.
        expect(failure).toContain(`Name=tag:KiroCrewHost,Values=${STACK_NAME}/${CREW_CONSTRUCT_ID}`);
        expect(failure).toContain("available");
        expect(failure).toContain("aws ec2 delete-volume");
        expect(failure.indexOf("describe-volumes")).toBeLessThan(failure.indexOf("delete-volume"));
        expect(failure.indexOf("delete-stack")).toBeLessThan(failure.indexOf("describe-volumes"));
    });

    it("MSC-13: runs only commands scripts/pipeline.sh has, and no 12-digit number", () => {
        const script = read("scripts/pipeline.sh");
        for (const m of setup.matchAll(/pipeline\.sh ([a-z-]+)/g)) {
            expect(script, m[1]).toMatch(new RegExp(`\\b${m[1]}\\)|\\|${m[1]}\\b|${m[1]}\\|`));
        }
        for (const text of [setup, pipelineDoc]) expect(text).not.toMatch(/\b\d{12}\b/);
    });
});

describe("docs/pipeline.md", () => {
    it("says it is a copy, of which kiro-remote commit, and that the two can drift until ark offers a package", () => {
        expect(pipelineDoc).toMatch(/second copy of \[kiro-remote's pipeline\]/);
        expect(pipelineDoc).toContain("`1c6f9bc`");
        expect(pipelineDoc).toMatch(/drift until \[ark\]/);
    });

    it("covers what happens on a merge, the roles, freeze and unfreeze, break-glass and why there is no rollback trigger", () => {
        for (const heading of [
            "## What happens on a merge",
            "## Freeze and unfreeze",
            "## Deploy by hand when the pipeline is broken",
            "## Why there is no rollback trigger",
            "## The roles",
            "## What only the first run shows",
        ]) {
            expect(pipelineDoc, heading).toContain(heading);
        }
        expect(pipelineDoc).toContain('./scripts/pipeline.sh freeze "deploying by hand"');
        expect(pipelineDoc).toContain("pnpm exec cdk deploy MySharedKiroCrew");
    });
});
