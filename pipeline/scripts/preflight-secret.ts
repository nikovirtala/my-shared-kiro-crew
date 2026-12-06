#!/usr/bin/env node
/**
 * The secret preflight (MSC-7, EX-2): refuses unless the Crew API key's secret exists and has a version marked
 * AWSCURRENT (pipeline/src/preflight/secret.ts). It reads the secret by its name (names.ts), which
 * deploy.toml's pattern for CREW_API_KEY_SECRET_ARN makes the setting's name too. The pipeline runs it as
 * the deploy role; by hand, with read-only credentials:
 *
 *   node pipeline/scripts/preflight-secret.ts
 *
 * Exit 0 = the secret has a current version, 1 = refused, with the reason on stdout. The value is never read.
 */
import { REGION, SECRET_NAME } from "../src/names.ts";
import { awsDescribers, describeFailure } from "../src/preflight/aws.ts";
import { checkSecret } from "../src/preflight/secret.ts";

try {
    const refusal = checkSecret(SECRET_NAME, REGION, awsDescribers(REGION).secret);
    if (refusal) {
        console.log(`REFUSED: ${refusal}`);
        process.exitCode = 1;
    } else {
        console.log(`OK: the secret ${SECRET_NAME} has a version marked AWSCURRENT`);
    }
} catch (err) {
    console.log(`REFUSED: the secret ${SECRET_NAME} could not be read: ${describeFailure(err)}`);
    process.exitCode = 1;
}
