/**
 * The image preflight (MSC-20, design "The image"): refuses a deploy whose `MACHINE_IMAGE_ID` is not an image
 * of the account's Region that is `available`, `arm64`, registered with `TpmSupport` `v2.0` and `BootMode`
 * `uefi`. Amazon Linux's own images have no TPM, and the setting cannot be added to an image afterwards, so the
 * image is a copy made by scripts/tpm-image.sh. Run as the deploy role (`ec2:DescribeImages`).
 */

/** What `aws ec2 describe-images` returns for an image, as far as the check reads it. */
export interface ImageDescription {
    readonly ImageId?: string;
    readonly State?: string;
    readonly Architecture?: string;
    readonly TpmSupport?: string;
    readonly BootMode?: string;
}

/** Describes one image. Returns undefined when the image does not exist; throws on any other error. */
export type DescribeImage = (imageId: string) => ImageDescription | undefined;

/** An AMI id: `ami-` and 8 or 17 hexadecimal digits. The placeholder in src/main.ts is not one. */
export const AMI_ID = /^ami-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;

const HOW = "run scripts/tpm-image.sh <source AMI id> and put the id it prints in src/main.ts (docs/setup.md)";

/** The refusal, one line per problem, or undefined when the image passes. */
export function checkImage(imageId: string, region: string, describe: DescribeImage): string | undefined {
    if (!AMI_ID.test(imageId)) {
        return `MACHINE_IMAGE_ID in src/main.ts is "${imageId}", not an image id: ${HOW}`;
    }
    const image = describe(imageId);
    if (image === undefined) {
        return `the image ${imageId} does not exist in ${region} (or the deploy role may not describe it): ${HOW}`;
    }
    const problems: string[] = [];
    if (image.State !== "available") problems.push(`its state is ${image.State ?? "unknown"}, not available`);
    if (image.Architecture !== "arm64")
        problems.push(`its architecture is ${image.Architecture ?? "unknown"}, not arm64`);
    if (image.TpmSupport !== "v2.0") {
        problems.push(`its TpmSupport is ${image.TpmSupport ?? "not set"}, not v2.0 (NitroTPM)`);
    }
    if (image.BootMode !== "uefi") problems.push(`its BootMode is ${image.BootMode ?? "not set"}, not uefi`);
    if (problems.length === 0) return undefined;
    return `the image ${imageId} cannot be the crew's: ${problems.join("; ")}. ${HOW}`;
}
