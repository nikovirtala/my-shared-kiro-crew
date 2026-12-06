import { AwsCdkTypeScriptAppProject } from "@nikovirtala/projen-constructs";
import { github, type TextFile } from "projen";

const project = new AwsCdkTypeScriptAppProject({
    name: "my-shared-kiro-crew",
    description: "The deployment of a shared Kiro Crew, hosted with cdk-shared-kiro-crew-host.",
    // The construct's peer dependency is aws-cdk-lib ^2.278.0.
    cdkVersion: "2.278.0",
    constructsVersion: "10.8.1",
    // projen-constructs builds on projen 0.104; 0.105 removed an enum it uses.
    projenVersion: "^0.104.31",
    // adr and issues run from node_modules for the git hooks; pinned to the versions in the agent setup.
    devDeps: ["@nikovirtala/projen-constructs", "@nikovirtala/adr@0.10.0", "@nikovirtala/issues@0.10.0"],
    // Pinned exactly: a bump is a reviewed pull request (task 2.1).
    deps: ["@nikovirtala/cdk-shared-kiro-crew-host@0.0.3"],
    projenrcTs: true,
    license: "MIT",
    copyrightOwner: "Niko Virtala",
});

// ark marks its logs' events as generated, so GitHub folds them in pull request diffs.
// projen owns .gitattributes, so the lines ark's init writes are declared here too.
project.gitattributes.addAttributes("docs/adr/events/**", "linguist-generated=true");
project.gitattributes.addAttributes("docs/issues/events/**", "linguist-generated=true");

// pnpm before 10 refuses pnpm-workspace.yaml without a packages field, so mise pins the pnpm
// that runs the project too, to the version packageManager in package.json names.
(project.tryFindFile("mise.toml") as TextFile).addLine('pnpm = "12.16.1"');

// ShellCheck runs on the image script before every build (GitHub's runners ship it; mise.toml lists it
// for local work).
(project.tryFindFile("mise.toml") as TextFile).addLine('shellcheck = "0.11.0"');
const shellcheck = project.addTask("shellcheck", {
    description: "Check the shell scripts with ShellCheck",
    exec: "shellcheck scripts/tpm-image.sh",
});
project.preCompileTask.spawn(shellcheck);

// The stack refuses to synthesize without the Crew API key secret's ARN, so the build's own synth gets a
// value that is obviously fake. It comes from this task only, never from a file the deploy could read, and
// it is built here so that no 12-digit number is written to a tracked file (MSC-5).
project.postCompileTask.reset();
project.postCompileTask.exec(
    "cdk synth -q -c crewApiKeySecretArn=\"arn:aws:secretsmanager:eu-west-1:$(printf '%012d' 0):secret:build-check-fake-AbCdEf\"",
);

// The image script runs end to end against the AWS Emulator, in a job of its own that fails when the emulator
// is missing, so that CI cannot skip the suite silently (the build job has no emulator and skips it, with a
// warning). The job runs when the script, its test or this workflow changes.
const imageScript = project.github?.addWorkflow("image-script");
imageScript?.on({
    pullRequest: {
        paths: ["scripts/tpm-image.sh", "test/tpm-image.test.ts", ".github/workflows/image-script.yml"],
    },
    workflowDispatch: {},
});
imageScript?.addJobs({
    emulator: {
        name: "scripts/tpm-image.sh against the AWS Emulator",
        runsOn: ["ubuntu-24.04-arm"],
        permissions: { contents: github.workflows.JobPermission.READ },
        env: { CI: "true", EMULATOR_REQUIRED: "1", ARTIFACTS: "${{ github.workspace }}/ci-artifacts" },
        steps: [
            { name: "Checkout", uses: "actions/checkout@v6" },
            { name: "Setup pnpm", uses: "pnpm/action-setup@v6.0.10", with: { version: "12.16.1" } },
            {
                name: "Setup Node.js",
                uses: "actions/setup-node@v7.0.0",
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
                name: "Run the image script's suite",
                run: "pnpm exec vitest run test/tpm-image.test.ts --coverage.enabled=false --reporter=verbose",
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

project.synth();
