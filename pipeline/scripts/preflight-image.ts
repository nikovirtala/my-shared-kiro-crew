#!/usr/bin/env node
/**
 * The image preflight (MSC-20): reads MACHINE_IMAGE_ID from src/main.ts and refuses unless the image exists,
 * is available, arm64, `TpmSupport` v2.0 and `BootMode` uefi (pipeline/src/preflight/image.ts). The pipeline
 * runs it as the deploy role (deploy.toml, `[[preflight]]` of kind `command`); by hand, with read-only
 * credentials:
 *
 *   node pipeline/scripts/preflight-image.ts
 *
 * Exit 0 = the image is usable, 1 = refused, with the reason on stdout.
 */
import { MACHINE_IMAGE_ID } from "../../src/main.ts";
import { REGION } from "../src/names.ts";
import { awsDescribers, describeFailure } from "../src/preflight/aws.ts";
import { checkImage } from "../src/preflight/image.ts";

try {
    const refusal = checkImage(MACHINE_IMAGE_ID, REGION, awsDescribers(REGION).image);
    if (refusal) {
        console.log(`REFUSED: ${refusal}`);
        process.exitCode = 1;
    } else {
        console.log(`OK: ${MACHINE_IMAGE_ID} is available, arm64, TpmSupport v2.0 and BootMode uefi`);
    }
} catch (err) {
    console.log(`REFUSED: the image ${MACHINE_IMAGE_ID} could not be read: ${describeFailure(err)}`);
    process.exitCode = 1;
}
