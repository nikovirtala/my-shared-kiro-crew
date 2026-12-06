import { AwsCdkTypeScriptAppProject } from "@nikovirtala/projen-constructs";
import type { TextFile } from "projen";

const project = new AwsCdkTypeScriptAppProject({
    name: "my-shared-kiro-crew",
    description: "The deployment of a shared Kiro Crew, hosted with cdk-shared-kiro-crew-host.",
    cdkVersion: "2.277.0",
    constructsVersion: "10.8.1",
    // projen-constructs builds on projen 0.104; 0.105 removed an enum it uses.
    projenVersion: "^0.104.31",
    // adr and issues run from node_modules for the git hooks; pinned to the versions in the agent setup.
    devDeps: ["@nikovirtala/projen-constructs", "@nikovirtala/adr@0.10.0", "@nikovirtala/issues@0.10.0"],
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

// The delivery board in docs/delivery is generated from the issue log and committed; it is never served.
project.addTask("board", {
    description: "Rebuild the delivery board's data from the issues and pull requests",
    exec: 'node docs/delivery/build-board.mjs --title "my-shared-kiro-crew delivery" --out docs/delivery',
    // `projen board --repo owner/name` for a clone whose origin is not on github.com.
    receiveArgs: true,
});
// The board is copied from nikovirtala/skills as it is, so Biome leaves it alone.
project.biome?.addFilePattern("!docs/delivery");

project.synth();
