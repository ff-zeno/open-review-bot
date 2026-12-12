import { runGit } from "../prepare/mirror.ts";

/** Returns unavailable when the mirror cannot establish ancestry for every compared head. */
export async function countReviewedCommits(commits: readonly string[], postedHeads: readonly string[], mirror: string): Promise<string | undefined> {
  if (commits.length === 0 || postedHeads.length === 0) return undefined;
  const heads = [...new Set(postedHeads)];
  for (const sha of [...commits, ...heads]) {
    if (!/^[a-f0-9]{40}$/i.test(sha)) return undefined;
    if ((await runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: mirror, allowFail: true })).code !== 0) return undefined;
  }
  let count = 0;
  for (const commit of commits) {
    for (const head of heads) {
      const result = await runGit(["merge-base", "--is-ancestor", commit, head], { cwd: mirror, allowFail: true });
      if (result.code > 1) return undefined;
      if (result.code === 0) { count++; break; }
    }
  }
  return `${count}/${commits.length}`;
}
