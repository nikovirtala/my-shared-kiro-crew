# Give the crew its own VPC with a public subnet and no NAT

## Context
The host needs outbound HTTPS to non-AWS hosts, so VPC endpoints cannot replace internet egress. Looking up the default VPC writes the account id into `cdk.context.json` in a public repository. Options weighed: the default VPC, a NAT gateway or instance with a private subnet, IPv6 with an egress-only gateway, and a public subnet with a public IP.

## Decision
The stack creates a VPC with one public subnet in one Availability Zone and an internet gateway, and no NAT. The instance gets a public IP; the construct's security group has no inbound rules, and a template test fails if any security group in the stack gains one.

## Scope
docs/design/my-shared-crew.md: network; the stack in `src/main.ts`.

## Consequences
No NAT cost and no lookups at synth. The instance has a public address, so a mistake in a security group would be reachable; the template test guards it. The Availability Zone is fixed, because the data volume lives in it.
