/**
 * The secret preflight (MSC-7, EX-2): refuses a deploy when the Crew API key's secret does not exist, is
 * scheduled for deletion, or has no version marked `AWSCURRENT`, which is what a secret that was created and
 * never given a value looks like. `DescribeSecret` lists the versions and their stages and never the value
 * (MSC-14). Run as the deploy role, after the `secret` preflight in deploy.toml has checked the setting's ARN.
 */

/** What `aws secretsmanager describe-secret` returns, as far as the check reads it. */
export interface SecretDescription {
    readonly Name?: string;
    readonly DeletedDate?: string | number;
    /** Version id to the staging labels on it. Absent for a secret with no version. */
    readonly VersionIdsToStages?: Readonly<Record<string, readonly string[]>>;
}

/** Describes a secret. Returns undefined when it does not exist; throws on any other error. */
export type DescribeSecret = (secretId: string) => SecretDescription | undefined;

const HOW = "create the key on the crew's Other hosts tab and put it in the secret (docs/setup.md), then merge again";

/** The refusal, or undefined when the secret has a current version. */
export function checkSecret(secretId: string, region: string, describe: DescribeSecret): string | undefined {
    const secret = describe(secretId);
    if (secret === undefined) {
        return `the secret ${secretId} does not exist in ${region} (or the deploy role may not describe it): create it and put the key in it (docs/setup.md)`;
    }
    if (secret.DeletedDate !== undefined) {
        return `the secret ${secretId} is scheduled for deletion: restore it or create a new one, and update CREW_API_KEY_SECRET_ARN (docs/setup.md)`;
    }
    const current = Object.values(secret.VersionIdsToStages ?? {}).some((stages) => stages.includes("AWSCURRENT"));
    if (!current) {
        return `the secret ${secretId} has no version marked AWSCURRENT, so it has no value the instance could read: ${HOW}`;
    }
    return undefined;
}
