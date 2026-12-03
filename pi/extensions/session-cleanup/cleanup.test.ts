import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { planGit } from "./git.ts";
import { planJira } from "./jira.ts";

function repository(t: TestContext, mergedPullRequestHeads: string[] = []) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cleanup-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, "repo");
    const worktree = join(root, "work tree");
    const exec = async (command: string, args: string[], options?: { cwd?: string }) => {
        if (command === "gh") {
            const stdout = JSON.stringify(mergedPullRequestHeads.map((headRefOid) => ({ headRefOid })));
            return { code: 0, stdout, stderr: "", killed: false };
        }
        const run = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf8" });
        return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr, killed: false };
    };
    const git = (...args: string[]) => {
        const run = spawnSync("git", args, { cwd: existsSync(repo) ? repo : root, encoding: "utf8" });
        assert.equal(run.status, 0, run.stderr);
        return run.stdout.trim();
    };
    git("init", "-q", "--initial-branch=main", repo);
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial");
    git("worktree", "add", "-b", "feat/current", worktree);
    git("branch", "feat/unrelated");
    return { exec, git, worktree, targets: { repo, branches: ["feat/current"], worktrees: [worktree], evidence: "Session checkout" } };
}

test("removes only the confirmed linked worktree and merged local branch", async (t) => {
    const { exec, git, targets, worktree } = repository(t);
    const plan = await planGit(exec, targets, [targets.repo], []);
    assert.equal(plan.length, 2);
    assert.ok(plan.every(({ deferred }) => !deferred));
    assert.ok(existsSync(worktree));
    for (const step of plan) await step.run();
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(git("branch", "--format=%(refname:short)").split("\n"), ["feat/unrelated", "main"]);
});

test("protects an active, dirty or unmerged linked worktree", async (t) => {
    const { exec, git, targets, worktree } = repository(t);
    await assert.rejects(planGit(exec, targets, [join(worktree, "subfolder")], []), /not a removable linked worktree/);
    const plan = await planGit(exec, targets, [], []);
    const untracked = join(worktree, "notes.txt");
    writeFileSync(untracked, "keep this");
    await assert.rejects(plan[0].run(), /untracked/);
    git("-C", worktree, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "not merged");
    await assert.rejects(planGit(exec, targets, [], []), /not provably merged/);
    assert.ok(existsSync(untracked));
});

test("defers removing the worktree this session is running in", async (t) => {
    const { exec, git, targets, worktree } = repository(t);
    const plan = await planGit(exec, targets, [], [join(worktree, "subfolder")]);
    assert.deepEqual(plan.map(({ deferred }) => deferred), [true, true]);
    for (const step of plan) await step.run();
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(git("branch", "--format=%(refname:short)").split("\n"), ["feat/unrelated", "main"]);
});

test("switches the session's primary checkout to the default branch before deleting its branch", async (t) => {
    const { exec, git, targets } = repository(t);
    git("switch", "-c", "feat/primary");
    const primary = { ...targets, branches: ["feat/primary"], worktrees: [] };
    await assert.rejects(planGit(exec, primary, [], []), /still checked out/);
    writeFileSync(join(targets.repo, "tracked.txt"), "tracked");
    git("add", "tracked.txt");
    await assert.rejects(planGit(exec, primary, [], [targets.repo]), /uncommitted changes/);
    git("rm", "-q", "--cached", "tracked.txt");
    const plan = await planGit(exec, primary, [], [targets.repo]);
    assert.deepEqual(plan.map(({ label, deferred }) => [label.split(" ")[0], deferred]), [["Switch", true], ["Delete", true]]);
    for (const step of plan) await step.run();
    assert.equal(git("branch", "--show-current"), "main");
    assert.deepEqual(git("branch", "--format=%(refname:short)").split("\n"), ["feat/current", "feat/unrelated", "main"]);
});

test("accepts a squash-merged branch only when a merged pull request has its exact tip", async (t) => {
    const commit = (git: (...args: string[]) => string, worktree: string) => {
        git("-C", worktree, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "squashed");
        return git("-C", worktree, "rev-parse", "HEAD");
    };
    const stale = repository(t, ["0000000000000000000000000000000000000000"]);
    commit(stale.git, stale.worktree);
    await assert.rejects(planGit(stale.exec, stale.targets, [], []), /no merged pull request has this exact tip/);

    const heads: string[] = [];
    const { exec, git, targets, worktree } = repository(t, heads);
    heads.push(commit(git, worktree));
    const plan = await planGit(exec, targets, [], []);
    for (const step of plan) await step.run();
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(git("branch", "--format=%(refname:short)").split("\n"), ["feat/unrelated", "main"]);
});

const issueUrl = "https://example.atlassian.net/browse/TEST-123";

function jiraStub(verifyDone = true) {
    let transitioned = false;
    const calls: { name: string; args: unknown }[] = [];
    const execute: ExtensionToolContext["executeTool"] = async (name, args) => {
        calls.push({ name, args });
        const status = { key: "TEST-123", fields: { status: { name: transitioned && verifyDone ? "Done" : "In Progress" } } };
        const transitions = { transitions: [{ id: "31", name: "Resolve", to: { name: "Done" } }] };
        if (name.endsWith("transitionJiraIssue")) transitioned = true;
        return {
            toolCall: { type: "toolCall" as const, id: "test", name, arguments: {} },
            isError: false,
            result: {
                content: [{ type: "text", text: JSON.stringify({ data: status }) }],
                structuredContent: name.endsWith("executeRead") ? { structuredContent: { data: transitions } } : undefined,
                details: {},
            },
        };
    };
    return { execute, calls };
}

test("plans the exact Jira transition and verifies the resulting status", async () => {
    const { execute, calls } = jiraStub();
    const plan = await planJira(execute, issueUrl);
    assert.ok(plan);
    assert.equal(calls.some((call) => call.name.endsWith("transitionJiraIssue")), false);
    await plan.run();
    assert.deepEqual(calls.find((call) => call.name.endsWith("transitionJiraIssue"))?.args, {
        cloudId: "https://example.atlassian.net", issueIdOrKey: "TEST-123", transitionId: "31",
    });
    assert.equal(await planJira(execute, issueUrl), undefined);
});

test("rejects unexpected Jira URLs and unverified transitions", async () => {
    const { execute, calls } = jiraStub(false);
    await assert.rejects(planJira(execute, "https://example.net/browse/TEST-123"), /full HTTPS Jira issue URL/);
    assert.equal(calls.length, 0);
    const plan = await planJira(execute, issueUrl);
    assert.ok(plan);
    await assert.rejects(plan.run(), /Could not verify/);
});
