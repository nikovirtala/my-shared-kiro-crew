# Copy kiro-remote's deployment pipeline, without a rollback trigger

## Context
ADR `tzne2ezc` copies kiro-remote's pipeline with the construct's `Connected` alarm as a CloudFormation rollback trigger. CloudFormation watches a trigger's alarms during the stack operation as well as for the monitoring period after it, and rolls back when one goes to `ALARM`; a trigger alarm that does not exist fails the whole operation. The `Connected` alarm treats missing data as breaching and alarms after 5 minutes. Every instance replacement leaves it without data for longer than that (the old instance is gone while the new one installs), so every upgrade would roll back, and the first deploy, which creates the alarm, would fail. Options weighed: drop the trigger, or a second alarm with a window longer than an upgrade, added as a trigger only after the first deploy.

## Decision
This repository copies kiro-remote's pipeline stack and scripts into `pipeline/`, trimmed to one stack, with no rollback trigger: `rollback_triggers` is empty. The proof that a deployment left the crew connected is the group's update, which completes only on the new instance's success signal, sent once the relay lease is connected, and then the smoke check, which needs a `Connected` datapoint of 1. A failed deploy or smoke check rolls back to the last good commit and freezes the pipeline, as in kiro-remote.

## Scope
docs/design/my-shared-crew.md: the pipeline and the smoke checks; `pipeline/` and `deploy.toml`.

## Consequences
Upgrades and the first deploy are not rolled back by an alarm that the replacement itself trips. A crew that disconnects after the smoke check has passed is reported by the construct's alarms to the topic, not rolled back. The construct's alarms keep their 5-minute window, so they fire during every upgrade: a person reading the topic sees an alarm and its recovery for each one.
