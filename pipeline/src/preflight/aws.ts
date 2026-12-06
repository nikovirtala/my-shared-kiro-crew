import { isNotFound, readOnlyAws } from "@nikovirtala/deployment";
import type { DescribeImage, ImageDescription } from "./image.ts";
import type { DescribeSecret, SecretDescription } from "./secret.ts";

/**
 * The two reads the preflights make, with the AWS CLI as the deploy role (the run gives the command its
 * credentials). Both go through the package's read-only runner, so a preflight cannot change anything.
 */
export function awsDescribers(
    region: string,
    env?: Readonly<Record<string, string | undefined>>,
): { image: DescribeImage; secret: DescribeSecret } {
    const aws = readOnlyAws({ region, ...(env ? { env } : {}) });
    return {
        image: (imageId) => {
            try {
                const res = aws("ec2", "describe-images", ["--image-ids", imageId]) as
                    | { Images?: ImageDescription[] }
                    | undefined;
                return res?.Images?.[0];
            } catch (err) {
                // InvalidAMIID.NotFound, and InvalidAMIID.Malformed for an id of the wrong shape.
                if (isNotFound(err) || /InvalidAMIID/.test(String((err as { stderr?: unknown }).stderr))) {
                    return undefined;
                }
                throw err;
            }
        },
        secret: (secretId) => {
            try {
                return aws("secretsmanager", "describe-secret", ["--secret-id", secretId]) as
                    | SecretDescription
                    | undefined;
            } catch (err) {
                if (isNotFound(err)) return undefined;
                throw err;
            }
        },
    };
}

/** What the scripts print when a read fails for a reason other than "not found", with the CLI's own words. */
export function describeFailure(err: unknown): string {
    const stderr = (err as { stderr?: unknown }).stderr;
    return String(typeof stderr === "string" && stderr.trim() ? stderr.trim() : (err as Error).message);
}
