# Phase 2: Upgrades go through the pipeline

## Goal
Upgrade the crew as the design intends: a pull request that changes the Kiro Crew version, or the construct release, deploys through the pipeline and keeps the crew's work.

## Notes
It waits for something outside this repository: a Kiro Crew release newer than the pinned one on the stable channel, or a construct release from the construct's Phase 2 (the idle hook, backups and restore). EX-1 is the example.

## Done when
An upgrade pull request deploys through the pipeline with the smoke checks passing, the template snapshot diff shows only the expected change, and the crew lists the same memories and skills as before.
