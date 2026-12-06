# Plan: The deployment of one shared Kiro Crew

The plan that builds the [design](../design/my-shared-crew.md). The work itself is tracked as issues: the plan is `zr8xtpxv`, its phases are `qnejnh48` and `n5a9t1mv`, and their tasks are part of them. Progress is read from the issues and the [delivery board](../delivery/index.html?plan=my-shared-crew), never from this page.

## Roadmap

```mermaid
flowchart TB
    P1["Phase 1: The crew runs, deployed by the pipeline"] --> G1{{"Gate 1: a merge deploys a crew the console shows Connected; the freeze drill works"}}
    G1 --> P2["Phase 2: Upgrades go through the pipeline"]
    P2 --> G2{{"Gate 2: an upgrade deploys through the pipeline and keeps the crew's work"}}
    style P1 fill:#EDE1FF,stroke:#8556CC
```

Phase 1 is the one that changes what users see: its last task deploys the crew.

## Ground rules

1. **One task, one pull request.** Each can be merged by itself, and each leaves `main` deployable.
2. **Every task has a way back.** A revert, deployed by the pipeline. The data volume is retained and snapshotted; no task moves data.
3. **A phase ends at its gate.** Later tasks may be built ahead, but nothing depends on a phase until its gate is met.

**Keeps running:** before task 1.3 nothing is deployed, and merges to `main` only build and test. From task 1.3 on, every merge to `main` deploys the crew; a task's pull request must pass its tests and the template snapshot, and its diff must show only the change it intends.

## Phase 1: The crew runs, deployed by the pipeline

Build the stack and the image script, copy kiro-remote's pipeline without a rollback trigger, and run the steps only a person can do, so a merge to `main` deploys the crew. Tasks 1.1 and 1.2 need nothing from a person; 1.3 is the person's part.

**Gate 1:** a merge to `main` deploys `MySharedKiroCrew` through the pipeline with its smoke checks passing; the bootstrap-status parameter reads `connected: <version> <time>`; the Kiro console shows the crew **Healthy** and **Connected**; and the freeze drill rolls back, freezes and notifies. The same deploy is Gate 1 of the [construct's plan](https://github.com/nikovirtala/cdk-shared-kiro-crew-host/blob/main/docs/plan/shared-crew-host.md).

## Phase 2: Upgrades go through the pipeline

Upgrade the crew as the design intends: one pull request that changes a version. It starts when there is something to upgrade to: a Kiro Crew release newer than the pinned one on the stable channel, or the construct release that carries its own Phase 2.

**Gate 2:** an upgrade pull request deploys through the pipeline with the smoke checks passing, the snapshot diff shows only the expected change, and the crew lists the same memories and skills as before (EX-1).

## Handing the work over

- **A task starts when what it reads exists,** whatever its phase. `issues ready` gives the order. Parallel tasks each get their own session and branch from `main`; pull requests are never stacked.
- **One task, one prompt,** written with the `coding-agent-feature-prompts` skill. It names the task id, the requirement ids, the Done when and the design section to read.
- **The pull request shows the evidence** its Done when asks for, and closes the task's issue in the same change, with a reason saying how each condition was met. It rebuilds the board's data (`pnpm exec projen board`) and commits it with the close.
- **A gate is checked, not assumed.** When a phase's last task merges, check the gate and close the phase issue with the evidence, or open the task that is missing. When the last gate is met, close the plan issue too.
