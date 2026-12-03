/** Exit code a check command returns while the workflow is still running (EX_TEMPFAIL). */
export const PENDING_EXIT = 75;
/** Consecutive broken checks before a watch gives up, so one network blip does not end it. */
export const MAX_CHECK_ERRORS = 3;
/** Wakes without user input before pi stops continuing on its own, to break fix-push-fail loops. */
export const MAX_AUTO_WAKES = 5;
const CHECK_TIMEOUT_MS = 60_000;
const OUTPUT_TAIL = 2_000;

export type Outcome = "passed" | "failed" | "pending" | "broken";
export type Ending = "passed" | "failed" | "timed out" | "broken";

export function outcomeOf(code: number | null): Outcome {
    if (code === 0) return "passed";
    if (code === 1) return "failed";
    if (code === PENDING_EXIT) return "pending";
    return "broken";
}

export interface WatchSpec {
    label: string;
    check: string;
    onSuccess: string;
    onFailure: string;
    cwd: string;
    intervalMs: number;
    timeoutMs: number;
}

export interface Watch extends WatchSpec {
    id: number;
    startedAt: number;
    errors: number;
    timer?: ReturnType<typeof setTimeout>;
}

/** Matches `pi.exec`, so tests can stub it. */
export type Exec = (
    command: string,
    args: string[],
    options: { cwd: string; timeout: number },
) => Promise<{ stdout: string; stderr: string; code: number | null; killed?: boolean }>;

export interface WatcherDeps {
    exec: Exec;
    /** Delivers the finished-watch message; `triggerTurn` is false once the auto-wake limit is hit. */
    wake(watch: Watch, ending: Ending, message: string, triggerTurn: boolean): void;
    onChange(watches: Watch[]): void;
    now?: () => number;
}

function tail(text: string): string {
    return text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text;
}

export function wakeMessage(watch: Watch, ending: Ending, output: string, autoContinue: boolean): string {
    const minutes = Math.round(watch.timeoutMs / 60_000);
    const status = {
        passed: "passed",
        failed: "failed",
        "timed out": `is still running after ${minutes} min, so the watch stopped`,
        broken: `stopped because its check command failed ${MAX_CHECK_ERRORS} times in a row`,
    }[ending];
    const next = {
        passed: watch.onSuccess,
        failed: watch.onFailure,
        "timed out": "Tell the user it timed out and where to check on it.",
        broken: "Fix the check command and register a new watch if the workflow still matters, or tell the user.",
    }[ending];
    return [
        `Workflow watch #${watch.id} "${watch.label}" ${status}.`,
        "",
        "Last check output:",
        "```",
        output || "(no output)",
        "```",
        "",
        autoContinue
            ? `Next step: ${next}`
            : `Planned next step: ${next}\nThe auto-continue limit (${MAX_AUTO_WAKES}) was reached. Do not act until the user replies.`,
        "Take irreversible actions (merging to the default branch, production deploys or job runs) only if the user's request asked for them.",
    ].join("\n");
}

export function createWatcher(deps: WatcherDeps) {
    const watches = new Map<number, Watch>();
    const now = deps.now ?? Date.now;
    let nextId = 1;
    let autoWakes = 0;

    const list = () => [...watches.values()];

    async function runCheck(watch: WatchSpec): Promise<{ outcome: Outcome; output: string }> {
        try {
            // No pipefail: the last command in the pipeline (usually `jq -e`) decides the outcome.
            const result = await deps.exec("bash", ["-c", watch.check], { cwd: watch.cwd, timeout: CHECK_TIMEOUT_MS });
            const output = tail(`${result.stdout}\n${result.stderr}`.trim());
            return { outcome: result.killed ? "broken" : outcomeOf(result.code), output };
        } catch (error) {
            return { outcome: "broken", output: error instanceof Error ? error.message : String(error) };
        }
    }

    function finish(watch: Watch, ending: Ending, output: string) {
        watches.delete(watch.id);
        deps.onChange(list());
        const autoContinue = autoWakes < MAX_AUTO_WAKES;
        if (autoContinue) autoWakes++;
        deps.wake(watch, ending, wakeMessage(watch, ending, output, autoContinue), autoContinue);
    }

    function schedule(watch: Watch) {
        watch.timer = setTimeout(() => void poll(watch), watch.intervalMs);
    }

    async function poll(watch: Watch) {
        if (!watches.has(watch.id)) return;
        const { outcome, output } = await runCheck(watch);
        if (!watches.has(watch.id)) return; // Cancelled while the check ran.

        if (outcome === "passed" || outcome === "failed") return finish(watch, outcome, output);
        watch.errors = outcome === "broken" ? watch.errors + 1 : 0;
        if (watch.errors >= MAX_CHECK_ERRORS) return finish(watch, "broken", output);
        if (now() - watch.startedAt >= watch.timeoutMs) return finish(watch, "timed out", output);
        schedule(watch);
    }

    /** Runs the check once; only a pending result registers a watch. */
    async function start(spec: WatchSpec): Promise<{ outcome: Outcome; output: string; watch?: Watch }> {
        const first = await runCheck(spec);
        if (first.outcome !== "pending") return first;
        const watch: Watch = { ...spec, id: nextId++, startedAt: now(), errors: 0 };
        watches.set(watch.id, watch);
        schedule(watch);
        deps.onChange(list());
        return { ...first, watch };
    }

    /** Cancels one watch, or every watch with "all". Returns how many were cancelled. */
    function cancel(target: number | "all"): number {
        const victims = target === "all" ? list() : list().filter((watch) => watch.id === target);
        for (const watch of victims) {
            clearTimeout(watch.timer);
            watches.delete(watch.id);
        }
        if (victims.length) deps.onChange(list());
        return victims.length;
    }

    return {
        start,
        cancel,
        list,
        /** The user spoke, so automatic continuation is allowed again. */
        resetAutoWakes: () => {
            autoWakes = 0;
        },
        dispose: () => {
            for (const watch of watches.values()) clearTimeout(watch.timer);
            watches.clear();
        },
    };
}

// shortcut: keyword heuristics, so unusual launchers slip through and the prompt rule is the main path; tune from real sessions.
const LAUNCH_COMMAND =
    /\b(git\s+push|gh\s+(pr\s+(create|merge)|workflow\s+run|run\s+rerun)|bundle\s+run|jobs\s+(run-now|submit)|--no-wait|terraform\s+apply|helm\s+(install|upgrade)|kubectl\s+(apply|rollout\s+restart))\b/;
const LAUNCH_OUTPUT = /\/actions\/runs\/\d+|\/jobs\/\d+\/runs\/\d+|#job\/\d+\/run\/\d+|"run_id"\s*:\s*\d+|Run URL:/;
/** Status reads print run URLs too; they check on work rather than start it. */
const STATUS_COMMAND = /\b(view|list|get|get-run|get-run-output|status|checks|watch|logs?)\b/;

/** True when a successful shell command looks like it started work that keeps running. */
export function startedBackgroundWork(command: string, output: string): boolean {
    if (LAUNCH_COMMAND.test(command)) return true;
    return LAUNCH_OUTPUT.test(output) && !STATUS_COMMAND.test(command);
}

export function nudgeMessage(commands: string[]): string {
    return [
        "These commands may have started work that keeps running after they returned:",
        ...commands.map((command) => `- \`${command.length > 200 ? `${command.slice(0, 200)}…` : command}\``),
        "",
        "If any did, call watch_workflow for each run now. If none did, reply with one short line saying so.",
    ].join("\n");
}
