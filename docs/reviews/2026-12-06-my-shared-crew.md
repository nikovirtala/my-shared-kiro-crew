# Review: Design document: Deployment of a personal shared Kiro Crew

- **Design:** [docs/design/my-shared-crew.md](../design/my-shared-crew.md)
- **Reviewer:** a fresh agent that did not draft the design, given only the design, the design-docs skill's review section and the sources the design cites
- **Date:** 2026-12-06
- **Verdict:** return to draft. The findings below were then addressed in the same pull request.

The mechanical check passed with no errors or warnings before the review. The reviewer confirmed the Region facts and that the construct allows a public IP.

| # | Finding | Resolution |
| --- | --- | --- |
| 1 | The default VPC lookup and the construct's cached image lookup write the account id into `cdk.context.json`, which contradicts the goal of committing no account id. | The stack creates its own VPC (MSC-15) and the AMI id is a constant (MSC-16), passed as the construct's new `machineImageId`; the default VPC is under Alternatives considered. |
| 2 | The heartbeat smoke check reported INFO on nearly every upgrade and left 2 to 5 minutes undefined. | The `Connected` alarm is a CloudFormation rollback trigger (MSC-18) and the smoke check polls for a datapoint for up to 5 minutes (MSC-11). The construct's design makes the metric and alarms MUSTs. |
| 3 | The instance status check had no verdict for a new instance. | `initializing` and `insufficient-data` are INFO (MSC-17). |
| 4 | Open questions block acceptance; decisions for ADRs were not listed. | Q-1 is a fact to read before the first deploy, Q-4 is withdrawn under the non-goal, Q-3 has a recommendation; the decisions for ADRs are listed under Cross-cutting concerns. |
| 5 | The public IP argument was thin. | The network section weighs endpoints, a NAT gateway, a NAT instance and IPv6, and names the residual risk; the alternatives say the same. No prices are given, because we have no source for them in `eu-north-1`. |
| 6 | EX-2's end state was incomplete. | The preflight refuses a secret with no `AWSCURRENT` version (MSC-7), so EX-2 is a refusal before anything deploys. |
| 7 | The setup list missed steps only a person can do. | The CodeConnections handshake, the GitHub token secret, the SNS confirmation, the policy simulation and the freeze drill are in the list. |
| 8 | MSC-5, MSC-9 and MSC-10 could not be tested as written. | MSC-5 scans tracked files for 12-digit numbers, MSC-9 is the pipeline's policy simulation, MSC-10 says exactly one. |
| 9 | The construct's `kiroRegion` includes `eu-west-1`, which neither public page lists. | The construct's design now cites Kiro Crew's remote crew doc, which lists it. |
| 10 | The preflight checked a name while the setting holds an ARN; EX-1's result was not exact. | The preflight describes the ARN; EX-1 names the smoke verdicts, `deploy status` and the GitHub deployment. |
