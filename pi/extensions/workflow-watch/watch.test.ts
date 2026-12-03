import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, test } from "node:test";
import {
    createWatcher,
    type Ending,
    type Exec,
    MAX_AUTO_WAKES,
    MAX_CHECK_ERRORS,
    outcomeOf,
    PENDING_EXIT,
    startedBackgroundWork,
    type Watch,
    type WatchSpec,
} from "./watch.ts";

const spec = (overrides: Partial<WatchSpec> = {}): WatchSpec => ({
    label: "CI",
    check: "true",
    onSuccess: "merge",
    onFailure: "read logs",
    cwd: process.cwd(),
    intervalMs: 1,
    timeoutMs: 60_000,
    ...overrides,
});

/** Exec that returns the given exit codes in order, repeating the last one. */
function scripted(codes: number[]): Exec & { calls: number } {
    const exec: Exec = async () => {
        const code = codes[Math.min(counted.calls++, codes.length - 1)];
        return { stdout: `code ${code}`, stderr: "", code, killed: false };
    };
    const counted = Object.assign(exec, { calls: 0 });
    return counted;
}

interface Woken {
    watch: Watch;
    ending: Ending;
    message: string;
    triggerTurn: boolean;
}

function harness(exec: Exec) {
    const woken: Woken[] = [];
    const changes: number[] = [];
    let notify: (() => void) | undefined;
    const watcher = createWatcher({
        exec,
        onChange: (watches) => changes.push(watches.length),
        wake: (watch, ending, message, triggerTurn) => {
            woken.push({ watch, ending, message, triggerTurn });
            notify?.();
        },
    });
    const nextWake = () => new Promise<void>((resolve) => (notify = resolve));
    return { watcher, woken, changes, nextWake };
}

describe("outcomeOf", () => {
    test("maps the exit-code contract", () => {
        assert.equal(outcomeOf(0), "passed");
        assert.equal(outcomeOf(1), "failed");
        assert.equal(outcomeOf(PENDING_EXIT), "pending");
        assert.equal(outcomeOf(2), "broken");
        assert.equal(outcomeOf(null), "broken");
    });
});

describe("createWatcher", () => {
    test("a run that already finished registers no watch", async () => {
        const { watcher, woken } = harness(scripted([0]));
        const result = await watcher.start(spec());
        assert.equal(result.outcome, "passed");
        assert.equal(result.watch, undefined);
        assert.equal(watcher.list().length, 0);
        assert.equal(woken.length, 0);
    });

    test("a pending run is polled until it passes, then wakes with the success step", async () => {
        const exec = scripted([PENDING_EXIT, PENDING_EXIT, 0]);
        const { watcher, woken, changes, nextWake } = harness(exec);
        const woke = nextWake();
        const { watch } = await watcher.start(spec());
        assert.ok(watch);
        await woke;
        assert.equal(exec.calls, 3);
        assert.equal(woken[0].ending, "passed");
        assert.equal(woken[0].triggerTurn, true);
        assert.match(woken[0].message, /Next step: merge/);
        assert.deepEqual(changes, [1, 0]);
    });

    test("a failure wakes with the failure step", async () => {
        const { watcher, woken, nextWake } = harness(scripted([PENDING_EXIT, 1]));
        const woke = nextWake();
        await watcher.start(spec());
        await woke;
        assert.equal(woken[0].ending, "failed");
        assert.match(woken[0].message, /Next step: read logs/);
    });

    test("a broken check is retried, and only consecutive breaks end the watch", async () => {
        const exec = scripted([PENDING_EXIT, 2, 2, PENDING_EXIT, ...Array(MAX_CHECK_ERRORS).fill(2)]);
        const { watcher, woken, nextWake } = harness(exec);
        const woke = nextWake();
        await watcher.start(spec());
        await woke;
        assert.equal(woken[0].ending, "broken");
        assert.equal(exec.calls, 4 + MAX_CHECK_ERRORS);
    });

    test("a watch past its timeout stops", async () => {
        const { watcher, woken, nextWake } = harness(scripted([PENDING_EXIT]));
        const woke = nextWake();
        await watcher.start(spec({ timeoutMs: 0 }));
        await woke;
        assert.equal(woken[0].ending, "timed out");
    });

    test("an exec that throws counts as a broken check", async () => {
        let calls = 0;
        const exec: Exec = async () => {
            if (calls++ === 0) return { stdout: "", stderr: "", code: PENDING_EXIT, killed: false };
            throw new Error("spawn failed");
        };
        const { watcher, woken, nextWake } = harness(exec);
        const woke = nextWake();
        await watcher.start(spec());
        await woke;
        assert.equal(woken[0].ending, "broken");
        assert.match(woken[0].message, /spawn failed/);
    });

    test("stops auto-continuing after the wake limit until the user speaks", async () => {
        // Alternates pending and passed, so each watch is registered and then finishes on its first poll.
        let calls = 0;
        const exec: Exec = async () => ({ stdout: "", stderr: "", code: calls++ % 2 === 0 ? PENDING_EXIT : 0, killed: false });
        const { watcher, woken, nextWake } = harness(exec);
        for (let i = 0; i <= MAX_AUTO_WAKES; i++) {
            const woke = nextWake();
            await watcher.start(spec());
            await woke;
        }
        assert.deepEqual(
            woken.map((w) => w.triggerTurn),
            [...Array(MAX_AUTO_WAKES).fill(true), false],
        );
        assert.match(woken.at(-1)!.message, /Do not act until the user replies/);
        watcher.resetAutoWakes();
        const woke = nextWake();
        await watcher.start(spec());
        await woke;
        assert.equal(woken.at(-1)!.triggerTurn, true);
    });

    test("cancel stops polling without waking", async () => {
        const exec = scripted([PENDING_EXIT]);
        const { watcher, woken } = harness(exec);
        const { watch } = await watcher.start(spec({ intervalMs: 20 }));
        assert.equal(watcher.cancel(watch!.id), 1);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(exec.calls, 1);
        assert.equal(woken.length, 0);
        assert.equal(watcher.cancel("all"), 0);
    });

    test("real bash: the last command in a pipeline decides the exit code", async () => {
        const exec: Exec = (command, args, options) =>
            new Promise((resolve) =>
                execFile(command, args, { cwd: options.cwd, timeout: options.timeout }, (error, stdout, stderr) =>
                    resolve({ stdout, stderr, code: error ? ((error as { code?: number }).code ?? null) : 0, killed: false }),
                ),
            );
        const { watcher } = harness(exec);
        const check = (json: string) =>
            `echo '${json}' | jq -e 'if .status != "completed" then halt_error(${PENDING_EXIT}) else .conclusion == "success" end'`;
        assert.equal((await watcher.start(spec({ check: check('{"status":"completed","conclusion":"success"}') }))).outcome, "passed");
        assert.equal((await watcher.start(spec({ check: check('{"status":"completed","conclusion":"failure"}') }))).outcome, "failed");
        assert.equal((await watcher.start(spec({ check: "false | true" }))).outcome, "passed");
        const pending = await watcher.start(spec({ check: check('{"status":"queued"}'), intervalMs: 60_000 }));
        assert.equal(pending.outcome, "pending");
        watcher.dispose();
    });
});

describe("startedBackgroundWork", () => {
    test("flags launch commands", () => {
        for (const command of [
            "git push -u origin feat/x",
            "cd repo && gh pr create --fill",
            "gh pr merge 12 --squash",
            "gh workflow run deploy.yml",
            "databricks bundle run my_job -t dev --no-wait",
            "databricks jobs run-now 123 --no-wait",
        ]) {
            assert.equal(startedBackgroundWork(command, ""), true, command);
        }
    });

    test("flags run handles in the output of other commands", () => {
        assert.equal(startedBackgroundWork("./release.sh", "Run URL: https://x.cloud.databricks.com/jobs/1/runs/2"), true);
        assert.equal(startedBackgroundWork("curl -X POST api/trigger", '{"run_id": 42}'), true);
    });

    test("ignores status reads and unrelated commands", () => {
        assert.equal(startedBackgroundWork("gh run view 99", "https://github.com/o/r/actions/runs/99"), false);
        assert.equal(startedBackgroundWork("databricks jobs get-run 2 -o json", '{"run_id": 2}'), false);
        assert.equal(startedBackgroundWork("rg deploy src", "deploy.ts"), false);
        assert.equal(startedBackgroundWork("git status", ""), false);
    });
});
