# 1.1 Build the stack and the image script

## Goal
`src/main.ts` deploys `SharedKiroCrewHost` from the released construct into its own VPC in `eu-west-1c`, on `m9g.large`, with the Kiro Crew and kiro-cli versions, the kiro-cli checksum, the Kiro profile Region and the AMI id as constants, and the Crew API key secret's ARN from a setting. `scripts/tpm-image.sh` copies an Amazon Linux 2023 arm64 AMI and registers its root snapshot with NitroTPM and UEFI boot mode.

## Notes
Implements MSC-1, MSC-2, MSC-3, MSC-4, MSC-5, MSC-12, MSC-14, MSC-15, MSC-16 and MSC-19 (docs/design/my-shared-crew.md: "Account and Regions", "Network", "The instance", "The image", "Settings and secrets").
- The construct's current release is 0.0.2, with Kiro Crew 0.14.2 and kiro-cli 3.8.2 as the versions its bootstrap was proven with.
- The AMI constant starts as a placeholder that the pipeline's preflight refuses (MSC-20, task 1.2); task 1.3 puts the real id in, after running the script.

## Done when
- Template tests, one per requirement listed in Notes and named with its id, pass in CI; a snapshot of the synthesized template is committed.
- `cdk.context.json` holds no account id, and the MSC-5 test fails on a planted 12-digit number.
- `scripts/tpm-image.sh` runs against the AWS Emulator: its calls and their answers in the pull request, and the registered image reads `TpmSupport` `v2.0`, `BootMode` `uefi` and `arm64`; or, where the emulator lacks a call, the gap is named and the script's arguments are checked against the AWS CLI's documentation.
