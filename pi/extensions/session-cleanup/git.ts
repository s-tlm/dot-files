import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export interface GitTargets {
    repo: string;
    branches: string[];
    worktrees: string[];
    evidence: string;
}

export interface Removal {
    label: string;
    /** Runs after pi exits, because it touches the checkout this session is running in. */
    deferred: boolean;
    run: () => Promise<void>;
}

function contains(path: string, child: string): boolean {
    const rel = relative(path, child);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/**
 * Plans removals for one repository. `protectedPaths` are never touched. `activePaths` are the
 * session's working directories: the checkouts holding them are only changed after pi exits.
 */
export async function planGit(
    exec: ExtensionAPI["exec"], targets: GitTargets, protectedPaths: string[], activePaths: string[],
): Promise<Removal[]> {
    if (![targets.repo, ...targets.worktrees].every(isAbsolute)) throw new Error("Git paths must be absolute.");
    let cwd = await realpath(targets.repo);
    const run = (...args: string[]) => exec("git", args, { cwd, timeout: 10_000 });
    const git = async (...args: string[]) => {
        const result = await run(...args);
        if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed in ${cwd}.`);
        return result.stdout;
    };
    const trees = (await git("worktree", "list", "--porcelain", "-z")).split("\0\0").filter(Boolean).map((entry) => {
        const fields = entry.split("\0");
        return {
            path: fields[0].slice("worktree ".length),
            head: fields.find((field) => field.startsWith("HEAD "))?.slice(5),
            branch: fields.find((field) => field.startsWith("branch "))?.slice(7),
            locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
        };
    });
    const main = trees[0];
    if (!main) throw new Error(`No primary worktree for ${cwd}.`);
    cwd = main.path;
    // The innermost worktree holding each active path, so nested worktrees resolve correctly.
    const activeTrees = new Set(activePaths.flatMap((path) => trees
        .filter((tree) => contains(tree.path, path))
        .sort((a, b) => b.path.length - a.path.length)
        .slice(0, 1)
        .map((tree) => tree.path)));
    const remoteHead = await run("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
    let base = remoteHead.code === 0 ? remoteHead.stdout.trim() : undefined;
    for (const name of ["main", "master", "trunk"]) {
        if (base) break;
        if ((await run("rev-parse", "--verify", "--quiet", `refs/heads/${name}`)).code === 0) base = `refs/heads/${name}`;
    }
    const defaultName = base?.replace(/^refs\/(remotes\/origin|heads)\//, "");
    const verifyMerged = async (head: string, label: string, branch?: string) => {
        if (base && (await run("merge-base", "--is-ancestor", head, base)).code === 0) return;
        // Squash and rebase merges rewrite commits, so also accept a merged pull request whose head is this exact tip.
        let ghError = "";
        if (branch && defaultName) {
            const prs = await exec("gh", [
                "pr", "list", "--head", branch, "--base", defaultName, "--state", "merged", "--json", "headRefOid", "--limit", "100",
            ], { cwd, timeout: 20_000 });
            if (prs.code === 0) {
                let heads: unknown;
                try {
                    heads = JSON.parse(prs.stdout);
                } catch {
                    ghError = " gh returned an unexpected response.";
                }
                if (Array.isArray(heads) && heads.some((pr) => pr?.headRefOid === head)) return;
            } else {
                ghError = ` gh failed: ${prs.stderr.trim().slice(0, 300)}`;
            }
        }
        throw new Error(`${label} is not provably merged into the default branch of ${cwd}, and no merged pull request has this exact tip.${ghError}`);
    };

    const removals: Removal[] = [];
    const removing = new Set<string>();
    const deferredTrees = new Set<string>();
    for (const path of targets.worktrees) {
        const canonical = await realpath(path);
        const tree = trees.slice(1).find((entry) => entry.path === canonical);
        if (!tree || !tree.head || tree.locked || protectedPaths.some((child) => contains(canonical, child))) {
            throw new Error(`${path} is not a removable linked worktree (it may be locked or hold this session's file).`);
        }
        if (removing.has(canonical)) continue;
        const branch = tree.branch?.replace(/^refs\/heads\//, "");
        const check = async () => {
            const head = await git("-C", canonical, "rev-parse", "HEAD");
            if (head.trim() !== tree.head) throw new Error(`${canonical} changed after the review.`);
            await verifyMerged(head.trim(), canonical, branch);
            if (await git("-C", canonical, "status", "--porcelain", "--untracked-files=all", "--ignored")) {
                throw new Error(`${canonical} has local, untracked or ignored files.`);
            }
        };
        await check();
        removing.add(canonical);
        const deferred = activeTrees.has(canonical);
        if (deferred) deferredTrees.add(canonical);
        removals.push({ label: `Remove worktree ${canonical}`, deferred, run: async () => {
            await check();
            await git("worktree", "remove", "--", canonical);
        } });
    }

    const defaultRef = defaultName && `refs/heads/${defaultName}`;
    const assertPrimaryClean = async () => {
        if (await git("status", "--porcelain", "--untracked-files=no")) throw new Error(`${main.path} has uncommitted changes.`);
    };
    for (const branch of new Set(targets.branches)) {
        const ref = `refs/heads/${branch}`;
        if (branch.startsWith("-") || ref === defaultRef || ["main", "master", "trunk"].includes(branch)) {
            throw new Error(`${branch} is protected in ${cwd}.`);
        }
        await git("check-ref-format", ref);
        const holder = trees.find((tree) => tree.branch === ref);
        // The session's own primary checkout can move to the default branch once pi has exited.
        const switchPrimary = holder === main && activeTrees.has(main.path) && defaultName !== undefined;
        if (holder && !removing.has(holder.path) && !switchPrimary) {
            throw new Error(`${branch} is still checked out in ${holder.path}.`);
        }
        const tip = (await git("rev-parse", "--verify", ref)).trim();
        await verifyMerged(tip, branch, branch);
        if (switchPrimary && defaultName) {
            await assertPrimaryClean();
            removals.push({ label: `Switch ${main.path} to ${defaultName}`, deferred: true, run: async () => {
                if ((await git("symbolic-ref", "--quiet", "HEAD")).trim() !== ref) throw new Error(`${main.path} is no longer on ${branch}.`);
                await assertPrimaryClean();
                await git("switch", defaultName);
            } });
        }
        removals.push({
            label: `Delete local branch ${branch} in ${cwd}`,
            deferred: switchPrimary || (holder !== undefined && deferredTrees.has(holder.path)),
            run: async () => {
                if ((await git("rev-parse", "--verify", ref)).trim() !== tip) throw new Error(`${branch} changed after the review.`);
                await verifyMerged(tip, branch, branch);
                // Force is needed for squash merges; verifyMerged has just proved this exact tip is merged.
                await git("branch", "-D", "--", branch);
            },
        });
    }
    return removals;
}
