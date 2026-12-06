#!/usr/bin/env bash
#
# Makes the shared crew's instance image: a copy of an Amazon Linux 2023 arm64 AMI registered
# with NitroTPM (TpmSupport v2.0) and UEFI boot mode, in the account the AWS CLI is signed in to.
# Amazon Linux's own AMIs are not registered that way, and the setting cannot be added to an
# image once it is registered (ADR x5ty96pb, design "The image").
#
# Usage: scripts/tpm-image.sh [source-ami-id]
#
#   With no argument the source is the latest Amazon Linux 2023 arm64 AMI, read from the public
#   SSM parameter /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64.
#
# What it does, in order:
#   1. copies the source image into the account (aws ec2 copy-image) and waits for it;
#   2. reads the copy's root device name and root snapshot;
#   3. registers a new image from that snapshot, with NitroTPM, UEFI, ENA and IMDSv2-only, and a
#      gp3 root volume that is deleted on termination, and waits for it;
#   4. checks the new image's TpmSupport, BootMode and Architecture;
#   5. deregisters the intermediate copy, keeping its snapshot, which the new image uses;
#   6. prints the new image id and the line to paste into src/main.ts.
#
# It writes to the account: run it as a person, never from a pipeline (AGENTS.md). It stops at the
# first failed call and says what it was doing; an intermediate copy it left is named in that
# message, so it can be deregistered by hand.
#
# Environment:
#   TPM_IMAGE_REGION  the Region to work in (default eu-west-1, the crew's Region)
#   AWS_*             the usual AWS CLI credentials and profile settings

set -Eeuo pipefail

REGION="${TPM_IMAGE_REGION:-eu-west-1}"
SSM_PARAMETER="/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
CREATED_BY="my-shared-kiro-crew/scripts/tpm-image.sh"

# What the script is doing, for the message printed when a call fails.
STEP="starting"
COPY_ID=""
NEW_ID=""

# What a stopped run left in the account, so that a person can clean it up.
report_leftovers() {
    if [[ -n "${COPY_ID}" ]]; then
        echo "tpm-image: the intermediate copy ${COPY_ID} was left in ${REGION}" >&2
    fi
    if [[ -n "${NEW_ID}" ]]; then
        echo "tpm-image: the new image ${NEW_ID} was left in ${REGION}" >&2
    fi
}

fail() {
    echo "tpm-image: $1" >&2
    report_leftovers
    exit 1
}

on_error() {
    local status=$?
    # -E hands this trap to command substitutions; only the main shell reports.
    if [[ "${BASHPID}" != "$$" ]]; then
        return
    fi
    echo "tpm-image: failed while ${STEP} (exit status ${status})" >&2
    report_leftovers
    exit "${status}"
}
trap on_error ERR

step() {
    STEP="$1"
    echo "tpm-image: ${STEP}" >&2
}

# aws ec2 wait gives up after 10 minutes; copying a root snapshot can take longer.
wait_for_image() {
    local image_id="$1" state attempt
    for attempt in 1 2 3 4 5 6; do
        if aws ec2 wait image-available --region "${REGION}" --image-ids "${image_id}"; then
            return 0
        fi
        state="$(aws ec2 describe-images --region "${REGION}" --image-ids "${image_id}" \
            --query 'Images[0].State' --output text)"
        if [[ "${state}" != "pending" ]]; then
            fail "image ${image_id} is ${state}, not available"
        fi
        echo "tpm-image: image ${image_id} is still pending (wait ${attempt} of 6)" >&2
    done
    fail "image ${image_id} was still pending after an hour"
}

if [[ $# -gt 1 ]] || [[ "${1:-}" == -* ]]; then
    echo "usage: scripts/tpm-image.sh [source-ami-id]" >&2
    exit 2
fi

SOURCE_ID="${1:-}"
if [[ -z "${SOURCE_ID}" ]]; then
    step "reading the latest Amazon Linux 2023 arm64 image id from ${SSM_PARAMETER}"
    SOURCE_ID="$(aws ssm get-parameter --region "${REGION}" --name "${SSM_PARAMETER}" \
        --query 'Parameter.Value' --output text)"
fi
if [[ ! "${SOURCE_ID}" =~ ^ami-[0-9a-f]+$ ]]; then
    fail "the source image id must look like ami-0123456789abcdef0; got \"${SOURCE_ID}\""
fi

STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
COPY_NAME="my-shared-kiro-crew-copy-${SOURCE_ID}-${STAMP}"
NEW_NAME="my-shared-kiro-crew-${SOURCE_ID}-${STAMP}"
TAGS="{Key=CreatedBy,Value=${CREATED_BY}},{Key=SourceImageId,Value=${SOURCE_ID}}"

step "checking that ${SOURCE_ID} is an arm64 image"
SOURCE_ARCHITECTURE="$(aws ec2 describe-images --region "${REGION}" --image-ids "${SOURCE_ID}" \
    --query 'Images[0].Architecture' --output text)"
if [[ "${SOURCE_ARCHITECTURE}" != "arm64" ]]; then
    fail "${SOURCE_ID} is ${SOURCE_ARCHITECTURE}; the crew runs on arm64 (m9g)"
fi

step "copying ${SOURCE_ID} into the account"
COPY_ID="$(aws ec2 copy-image --region "${REGION}" --source-region "${REGION}" \
    --source-image-id "${SOURCE_ID}" --name "${COPY_NAME}" \
    --description "Intermediate copy of ${SOURCE_ID}; its root snapshot backs ${NEW_NAME}" \
    --tag-specifications \
    "ResourceType=image,Tags=[${TAGS},{Key=Purpose,Value=intermediate-copy}]" \
    "ResourceType=snapshot,Tags=[${TAGS},{Key=Purpose,Value=root-snapshot}]" \
    --query 'ImageId' --output text)"

step "waiting for the copy ${COPY_ID}"
wait_for_image "${COPY_ID}"

step "reading the root device and root snapshot of ${COPY_ID}"
ROOT_DEVICE="$(aws ec2 describe-images --region "${REGION}" --image-ids "${COPY_ID}" \
    --query 'Images[0].RootDeviceName' --output text)"
ROOT_SNAPSHOT="$(aws ec2 describe-images --region "${REGION}" --image-ids "${COPY_ID}" \
    --query "Images[0].BlockDeviceMappings[?DeviceName=='${ROOT_DEVICE}'].Ebs.SnapshotId | [0]" \
    --output text)"
ROOT_SIZE="$(aws ec2 describe-images --region "${REGION}" --image-ids "${COPY_ID}" \
    --query "Images[0].BlockDeviceMappings[?DeviceName=='${ROOT_DEVICE}'].Ebs.VolumeSize | [0]" \
    --output text)"
if [[ ! "${ROOT_SNAPSHOT}" =~ ^snap-[0-9a-f]+$ ]] || [[ ! "${ROOT_SIZE}" =~ ^[0-9]+$ ]]; then
    fail "${COPY_ID} has no root snapshot at ${ROOT_DEVICE} (snapshot \"${ROOT_SNAPSHOT}\", size \"${ROOT_SIZE}\")"
fi

step "registering ${NEW_NAME} from snapshot ${ROOT_SNAPSHOT}"
NEW_ID="$(aws ec2 register-image --region "${REGION}" \
    --name "${NEW_NAME}" \
    --description "Amazon Linux 2023 arm64 from ${SOURCE_ID} with NitroTPM and UEFI, for my-shared-kiro-crew" \
    --architecture arm64 --virtualization-type hvm --ena-support \
    --boot-mode uefi --tpm-support v2.0 --imds-support v2.0 \
    --root-device-name "${ROOT_DEVICE}" \
    --block-device-mappings \
    "DeviceName=${ROOT_DEVICE},Ebs={SnapshotId=${ROOT_SNAPSHOT},VolumeSize=${ROOT_SIZE},VolumeType=gp3,DeleteOnTermination=true}" \
    --tag-specifications "ResourceType=image,Tags=[${TAGS},{Key=Purpose,Value=crew-host-image}]" \
    --query 'ImageId' --output text)"

step "waiting for the new image ${NEW_ID}"
wait_for_image "${NEW_ID}"

step "checking the new image ${NEW_ID}"
READ_BACK="$(aws ec2 describe-images --region "${REGION}" --image-ids "${NEW_ID}" \
    --query 'Images[0].[TpmSupport,BootMode,Architecture]' --output text)"
if [[ "${READ_BACK}" != $'v2.0\tuefi\tarm64' ]]; then
    fail "${NEW_ID} reads TpmSupport/BootMode/Architecture \"${READ_BACK//$'\t'/ }\"; expected \"v2.0 uefi arm64\""
fi

# The copy's snapshot stays: the new image's root volume is that snapshot.
step "deregistering the intermediate copy ${COPY_ID}, keeping its snapshot ${ROOT_SNAPSHOT}"
aws ec2 deregister-image --region "${REGION}" --image-id "${COPY_ID}" > /dev/null
COPY_ID=""

STEP="done"
echo "tpm-image: registered ${NEW_ID} (TpmSupport v2.0, BootMode uefi, arm64) from ${SOURCE_ID}" >&2
echo "${NEW_ID}"
echo "Paste this line into src/main.ts:"
echo "export const MACHINE_IMAGE_ID = \"${NEW_ID}\";"
