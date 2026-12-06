import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A standalone 12-digit number: an AWS account id. Word boundaries keep out the hex ids of AMIs,
 * snapshots and volumes (`snap-0123456789abcdef0`), which can hold 12 digits in a row, and the
 * longer digit runs of timestamps and hashes.
 */
const ACCOUNT_ID = /\b\d{12}\b/g;

/** One 12-digit number in one file. The number itself is not kept: a report must not repeat it. */
export interface Finding {
    readonly file: string;
    readonly line: number;
}

/** The files `git ls-files` lists in `root`, which are the files a commit would publish. */
export function trackedFiles(root: string): string[] {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
}

/** Every standalone 12-digit number in the tracked files of the repository at `root`. */
export function findTwelveDigitNumbers(root: string): Finding[] {
    const findings: Finding[] = [];
    for (const file of trackedFiles(root)) {
        let text: string;
        try {
            // latin1 reads any byte, so a binary file is scanned too instead of skipped.
            text = readFileSync(join(root, file), "latin1");
        } catch {
            continue; // listed, but deleted from the working tree
        }
        text.split("\n").forEach((line, index) => {
            if (line.match(ACCOUNT_ID)) {
                findings.push({ file, line: index + 1 });
            }
        });
    }
    return findings;
}
