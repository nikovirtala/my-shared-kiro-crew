import { AwsCdkTypeScriptAppProject } from "@nikovirtala/projen-constructs";
import { github, JsonFile, type TextFile } from "projen";

const project = new AwsCdkTypeScriptAppProject({
    name: "my-shared-kiro-crew",
    description: "The deployment of a shared Kiro Crew, hosted with cdk-shared-kiro-crew-host.",
    // The construct's peer dependency is aws-cdk-lib ^2.278.0.
    cdkVersion: "2.278.0",
    constructsVersion: "10.8.1",
    // projen has no version here on purpose. projen-constructs peers on one 0.x minor of projen, and only an
    // unpinned projen is in the upgrade task's npm-check-updates filter, whose --peer moves the two together.
    // adr and issues run from node_modules for the git hooks; pinned to the versions in the agent setup.
    devDeps: [
        "@nikovirtala/projen-constructs",
        "@nikovirtala/adr@0.10.0",
        "@nikovirtala/issues@0.10.0",
        // The pipeline's run, its smoke helpers and its `deploy` binary (pipeline/, deploy.toml). Pinned exactly, as
        // the construct is: it is a 0.x prerelease whose API can change, so a bump is a reviewed pull request.
        "@nikovirtala/deployment@0.1.0",
    ],
    // Pinned exactly: a bump is a reviewed pull request (task 2.1).
    deps: ["@nikovirtala/cdk-shared-kiro-crew-host@0.0.5"],
    projenrcTs: true,
    // projen-constructs pins a pnpm of its own. This one replaces it, and mise.toml and the image-script job below repeat it.
    pnpmVersion: "12.30.1",
    license: "MIT",
    copyrightOwner: "Niko Virtala",
});

// ark marks its logs' events as generated, so GitHub folds them in pull request diffs.
// projen owns .gitattributes, so the lines ark's init writes are declared here too.
project.gitattributes.addAttributes("docs/adr/events/**", "linguist-generated=true");
project.gitattributes.addAttributes("docs/issues/events/**", "linguist-generated=true");

// pnpm before 10 refuses pnpm-workspace.yaml without a packages field, so mise pins the pnpm
// that runs the project too, to the version packageManager in package.json names.
(project.tryFindFile("mise.toml") as TextFile).addLine('pnpm = "12.30.1"');

// ShellCheck runs on the image script before every build (GitHub's runners ship it; mise.toml lists it
// for local work).
(project.tryFindFile("mise.toml") as TextFile).addLine('shellcheck = "0.11.0"');
const shellcheck = project.addTask("shellcheck", {
    description: "Check the shell scripts with ShellCheck",
    exec: "shellcheck scripts/tpm-image.sh scripts/pipeline.sh",
});
project.preCompileTask.spawn(shellcheck);

// The stack refuses to synthesize without the Crew API key secret's ARN, so the build's own synth gets a
// value that is obviously fake. It comes from this task only, never from a file the deploy could read, and
// it is built here so that no 12-digit number is written to a tracked file (MSC-5).
project.postCompileTask.reset();
project.postCompileTask.exec(
    "cdk synth -q -c crewApiKeySecretArn=\"arn:aws:secretsmanager:eu-west-1:$(printf '%012d' 0):secret:build-check-fake-AbCdEf\"",
);

// The image script, the pipeline's preflights and its smoke checks run end to end against the AWS Emulator, in a job of its own that fails when the emulator
// is missing, so that CI cannot skip the suite silently (the build job has no emulator and skips it, with a
// warning). The job runs when the script, its test or this workflow changes.
const imageScript = project.github?.addWorkflow("image-script");
imageScript?.on({
    pullRequest: {
        paths: [
            "scripts/tpm-image.sh",
            "test/tpm-image.test.ts",
            "pipeline/src/preflight/**",
            "pipeline/src/smoke/**",
            "pipeline/test/emulator.test.ts",
            ".github/workflows/image-script.yml",
        ],
    },
    workflowDispatch: {},
});
imageScript?.addJobs({
    emulator: {
        name: "the image script, the preflights and the smoke checks against the AWS Emulator",
        runsOn: ["ubuntu-24.04-arm"],
        permissions: { contents: github.workflows.JobPermission.READ },
        env: { CI: "true", EMULATOR_REQUIRED: "1", ARTIFACTS: "${{ github.workspace }}/ci-artifacts" },
        steps: [
            { name: "Checkout", uses: "actions/checkout@v6" },
            { name: "Setup pnpm", uses: "pnpm/action-setup@v6.1.1", with: { version: "12.30.1" } },
            {
                name: "Setup Node.js",
                uses: "actions/setup-node@v7.2.0",
                with: { "node-version": "26.13.1", "package-manager-cache": false },
            },
            { name: "Install dependencies", run: "pnpm i --no-frozen-lockfile" },
            {
                name: "Install the AWS Emulator",
                run: [
                    "curl -fsSLo aws-emulator.deb https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator_arm64.deb",
                    "sudo apt-get install -y ./aws-emulator.deb",
                    'echo "/opt/aws-emulator/bin" >> "$GITHUB_PATH"',
                ].join("\n"),
            },
            {
                name: "Run the emulator suites",
                run: "pnpm exec vitest run test/tpm-image.test.ts pipeline/test/emulator.test.ts --coverage.enabled=false --reporter=verbose",
            },
            {
                name: "Upload the transcript",
                if: "always()",
                uses: "actions/upload-artifact@v7",
                with: { name: "tpm-image-transcript", path: "ci-artifacts", "if-no-files-found": "warn" },
            },
        ],
    },
});
project.gitignore.exclude("/ci-artifacts/");

// The delivery board in docs/delivery is generated from the issue log and committed; it is never served.
project.addTask("board", {
    description: "Rebuild the delivery board's data from the issues and pull requests",
    exec: 'node docs/delivery/build-board.mjs --title "my-shared-kiro-crew delivery" --out docs/delivery',
    // `projen board --repo owner/name` for a clone whose origin is not on github.com.
    receiveArgs: true,
});
// The board is copied from nikovirtala/skills as it is, so Biome leaves it alone.
project.biome?.addFilePattern("!docs/delivery");
// The template snapshot is written by Vitest, not by hand, so Biome leaves it alone.
project.biome?.addFilePattern("!test/__snapshots__");

// ---- The pipeline (task 1.2, docs/pipeline.md) ------------------------------------------------------------
// The pipeline is a second CDK app under pipeline/ (bin, src, scripts, test), deployed by hand once and never by
// the pipeline itself. It stays in this one projen project, not a subproject: it shares the toolchain, the
// lockfile and @nikovirtala/deployment with the crew's app, its tests run in the same Vitest, and its lint in the
// same Biome. What it needs of its own is a tsconfig that reaches src/main.ts (the Region, the stack's name, the
// image id and the settings' keys are read from there, not repeated), a cdk.json, and tasks that type-check and
// synthesize it, so that `projen build` and CI cover them.
new JsonFile(project, "pipeline/cdk.json", {
    obj: {
        app: "node bin/pipeline.ts",
        output: "cdk.out.pipeline",
        context: {
            "@aws-cdk/core:checkSecretUsage": true,
            "@aws-cdk/aws-iam:minimizePolicies": true,
            "@aws-cdk/core:validateSnapshotRemovalPolicy": true,
            "@aws-cdk/core:newStyleStackSynthesis": true,
            "@aws-cdk/core:target-partitions": ["aws", "aws-cn"],
        },
    },
});
new JsonFile(project, "pipeline/tsconfig.json", {
    obj: {
        extends: "../tsconfig.json",
        compilerOptions: { rootDir: "..", noEmit: true },
        include: ["./**/*.ts", "../src/**/*.ts"],
        exclude: ["node_modules", "cdk.out.pipeline"],
    },
});
project.gitignore.exclude("/pipeline/cdk.out.pipeline/", "/cdk.out.deploy/", "/deploy.env");
// Biome lints the pipeline's code too; the files projen writes there are left to projen.
project.biome?.addFilePattern("pipeline/**");

const pipelineTypecheck = project.addTask("pipeline:typecheck", {
    description: "Type-check the pipeline app, its scripts and its tests",
    exec: "tsc --noEmit -p pipeline/tsconfig.json",
});
const pipelineSynth = project.addTask("pipeline:synth", {
    description: "Synthesize the pipeline app (needs no account and no credentials)",
    cwd: "pipeline",
    exec: "cdk synth --quiet",
});
project.compileTask.spawn(pipelineTypecheck);
project.postCompileTask.spawn(pipelineSynth);

// What the pipeline's check step runs (pipeline/src/pipeline-stack.ts, `buildSpec`): projen's build, tests
// included, without the steps that write files or install Homebrew. `projen build` starts with `default`
// (which regenerates the project and runs install:homebrew, which fails in CodeBuild as root) and `test` runs
// Biome with --write and Vitest with snapshot updating on (`update: true` in the generated vitest.config.ts, which
// the command line cannot turn off); a check must not rewrite what it checks. So Biome only checks, and a
// snapshot that Vitest had to write fails the check through git.
const check = project.addTask("check", {
    description: "The project's build and tests without writing files: what the deploy pipeline runs before it deploys",
});
check.spawn(project.preCompileTask);
check.spawn(project.compileTask);
check.spawn(project.postCompileTask);
check.exec("biome check --no-errors-on-unmatched");
check.exec("vitest run");
check.exec("sh -c 'test -z \"$(git status --porcelain -- test/__snapshots__)\"'");

project.synth();
