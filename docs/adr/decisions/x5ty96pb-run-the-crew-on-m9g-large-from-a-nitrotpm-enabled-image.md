# Run the crew on m9g.large from a NitroTPM-enabled image

## Context
The construct defaults to `m7g.xlarge` (4 vCPU, 16 GiB), sized for agents that do their work on the host. This crew's coding work runs in Kiro cloud sessions through kiro-remote, so the host runs the gateway, the relay lease, schedules, memory and the crew's own chat turns, whose model runs remotely: the largest resident pieces are the memory-search model (about 610 MB), the Python gateway and a kiro-cli or engine process per running chat. The deployment is also where new instance generations and platform features are tried. The host should have a NitroTPM, which needs a Nitro instance type that supports it and an image registered with `TpmSupport = v2.0` and UEFI boot mode; Amazon Linux AMIs are not registered that way, and the setting cannot be added to an image after it is registered. Options weighed for size: `m9g.medium` (1 vCPU, 4 GiB), `m9g.large` (2 vCPU, 8 GiB), the default.

## Decision
The stack passes `instanceType: m9g.large` and `architecture: ARM_64`. Its image is our own copy of an Amazon Linux 2023 arm64 AMI, registered from the copy's root snapshot with `--tpm-support v2.0` and `--boot-mode uefi` by a script a person runs (`aws ec2 copy-image`, then `aws ec2 register-image`); its id is the AMI constant in `src/main.ts`. The preflight refuses a deploy whose image is not `arm64` with `TpmSupport` `v2.0` and `BootMode` `uefi`.

## Scope
docs/design/my-shared-crew.md: the instance, the image, the preflight and the steps only a person can do; `src/main.ts`; the image script; `docs/setup.md`.

## Consequences
The host costs about half the default, and every image bump is a script run plus a pull request instead of a pull request alone. `m9g.medium` stays an option once the crew's memory use is known; a first install on one vCPU risks the bootstrap timeout. Changing the instance type later needs a type that also supports NitroTPM. The TPM's state is not in EBS snapshots, so nothing on the data volume may be sealed to it: a replacement instance or a restored volume could not unseal it. UEFI Secure Boot with Amazon Linux's published UEFI data can be added at the same registration later.
