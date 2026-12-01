import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export interface GitTargets {
    repo: string;
    branches: string[];
    worktrees: string[];
    evidence: string;
}

interface Removal {
    label: string;
    run: () => Promise<void>;
}

function contains(path: string, child: string): boolean {
    const rel = relative(path, child);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export async function planGit(exec: ExtensionAPI["exec"], targets: GitTargets, protectedPaths: string[]): Promise<Removal[]> {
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
    const remoteHead = await run("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
    const localDefault = ["main", "master", "trunk"].find((name) => main.branch === `refs/heads/${name}`);
    const base = remoteHead.code === 0 ? remoteHead.stdout.trim() : localDefault ? `refs/heads/${localDefault}` : undefined;
    const verifyMerged = async (head: string, label: string) => {
        if (!base || (await run("merge-base", "--is-ancestor", head, base)).code !== 0) {
            throw new Error(`${label} is not provably merged into the default branch of ${cwd}.`);
        }
    };

    const removals: Removal[] = [];
    const removing = new Set<string>();
    for (const path of targets.worktrees) {
        const canonical = await realpath(path);
        const tree = trees.slice(1).find((entry) => entry.path === canonical);
        if (!tree || !tree.head || tree.locked || protectedPaths.some((child) => contains(canonical, child))) {
            throw new Error(`${path} is not a removable linked worktree (it may be locked or in use by this session).`);
        }
        if (removing.has(canonical)) continue;
        const check = async () => {
            const head = await git("-C", canonical, "rev-parse", "HEAD");
            if (head.trim() !== tree.head) throw new Error(`${canonical} changed after the review.`);
            await verifyMerged(head.trim(), canonical);
            if (await git("-C", canonical, "status", "--porcelain", "--untracked-files=all", "--ignored")) {
                throw new Error(`${canonical} has local, untracked or ignored files.`);
            }
        };
        await check();
        removing.add(canonical);
        removals.push({ label: `Remove worktree ${canonical}`, run: async () => {
            await check();
            await git("worktree", "remove", "--", canonical);
        } });
    }

    const defaultBranch = base?.replace(/^refs\/remotes\/origin\//, "refs/heads/");
    for (const branch of new Set(targets.branches)) {
        const ref = `refs/heads/${branch}`;
        if (branch.startsWith("-") || ref === defaultBranch || ["main", "master", "trunk"].includes(branch)
            || trees.some((tree) => tree.branch === ref && !removing.has(tree.path))) {
            throw new Error(`${branch} is protected or still checked out in ${cwd}.`);
        }
        await git("check-ref-format", ref);
        const tip = (await git("rev-parse", "--verify", ref)).trim();
        await verifyMerged(tip, branch);
        removals.push({ label: `Delete local branch ${branch} in ${cwd}`, run: async () => {
            if ((await git("rev-parse", "--verify", ref)).trim() !== tip) throw new Error(`${branch} changed after the review.`);
            await verifyMerged(tip, branch);
            await git("branch", "-d", "--", branch);
        } });
    }
    return removals;
}
