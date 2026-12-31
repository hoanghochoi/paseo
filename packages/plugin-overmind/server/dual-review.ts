import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);

/** A git revision; a leading "-" would be read as an option. */
export const ReviewBaseSchema = z
  .string()
  .trim()
  .regex(/^[\w./~^@{}][\w./~^@{}-]*$/, "a git revision such as HEAD, main or a commit id")
  .max(200);

function newFileDiff(file: string, bytes: Buffer): string {
  const header = `diff --git a/${file} b/${file}\nnew file mode 100644\n`;
  if (bytes.includes(0)) return `${header}Binary files /dev/null and b/${file} differ\n`;
  const text = bytes.toString("utf8");
  if (!text) return header;
  const lines = text.replace(/\n$/, "").split("\n");
  return `${header}--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines
    .map((line) => `+${line}`)
    .join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}`;
}

/**
 * Freezes the working tree's change against `base`, untracked files included, into a file
 * outside every repository, so both reviewers read the same snapshot while writers go on.
 */
export async function freezeDiff(
  cwd: string,
  base: string,
): Promise<{ path: string; sha256: string }> {
  const git = (args: string[]) =>
    run("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const inRepository = await git(["rev-parse", "--is-inside-work-tree"]).then(
    ({ stdout }) => stdout.trim() === "true",
    () => false,
  );
  if (!inRepository)
    throw new Error(
      `OVERMIND_REVIEW_NO_GIT: dual_review reviews a git diff, and ${cwd} is not a git repository. Ask the Supervisor whether to put the project under git, or create a review Peer with a brief listing the files to review.`,
    );
  const tracked = (await git(["diff", "--no-color", "--no-ext-diff", base, "--"])).stdout;
  const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"])).stdout
    .split("\0")
    .filter(Boolean);
  const added = await Promise.all(
    untracked.map(async (file) => newFileDiff(file, await readFile(join(cwd, file)))),
  );
  const diff = tracked + added.join("");
  if (!diff.trim())
    throw new Error(`OVERMIND_REVIEW_EMPTY: the working tree has no change against ${base}`);
  const path = join(await mkdtemp(join(tmpdir(), "overmind-review-")), "change.diff");
  await writeFile(path, diff);
  return { path, sha256: createHash("sha256").update(diff).digest("hex") };
}

/** The same prompt for both reviewers: what the work is for, never how it was built. */
export function reviewPrompt(
  side: string,
  goal: string,
  diffPath: string,
  base: string,
  cwd: string,
): string {
  return [
    `[Overmind dual-review · reviewer ${side}]`,
    `What the work is for:\n${goal}`,
    `Review the frozen change in ${diffPath} (against ${base}) in the repository at ${cwd}. Read the surrounding code as you need.`,
    "Look for: wrong behavior, broken invariants and edge cases, security problems, checks that pass without proving anything, needless complexity, and mismatches with the repository's existing patterns.",
    "Your final reply is the review: a list of findings, each with severity (blocker, should fix, minor), where (file:line), the evidence, and the smallest fix. Say nothing about what is fine. If you find nothing, say so.",
    "Read-only: do not modify any file in the repository or its git state. Another reviewer on a different model reviews the same change; you will not see its review and must not look for it.",
  ].join("\n\n");
}
