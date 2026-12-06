# Deploy the crew to the cloudgardener-dev account

## Context
The crew needs an AWS account for its host, its pipeline and its secret (design Q-3). Options weighed: the account kiro-remote deploys to, or another account.

## Decision
The crew, its pipeline and its Crew API key secret are deployed to the cloudgardener-dev account. The account id stays out of the repository: the pipeline and `deploy.env` name it.

## Scope
docs/design/my-shared-crew.md: account and Regions; the pipeline stack under `pipeline/`.

## Consequences
The CDK bootstrap, the CodeConnections connection and the pipeline's roles are set up in that account. Session Manager access to the crew is whoever may start sessions there.
