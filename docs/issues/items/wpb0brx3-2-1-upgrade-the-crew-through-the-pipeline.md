# 2.1 Upgrade the crew through the pipeline

## Goal
A pull request bumps the Kiro Crew version to the next release on the stable channel, or the construct to the release that carries its Phase 2, with the checksums that go with it, and the pipeline deploys it.

## Notes
EX-1. Starts when that release exists. The construct's rolling update snapshots the volume before the new version mounts it; the snapshot's tags show `from` and `to`.

## Done when
- The template snapshot diff shows only the expected change (the user data, or the construct's new resources).
- The pipeline's run deploys it with the smoke checks passing, and a snapshot tagged with the old and new versions exists.
- The crew lists the same memories and skills as before the upgrade.
