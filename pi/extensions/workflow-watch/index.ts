import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createWatcher, nudgeMessage, PENDING_EXIT, startedBackgroundWork } from "./watch.ts";

const STATUS_KEY = "workflow-watch";

const DESCRIPTION = `Watch a workflow that keeps running after the command that started it (CI, deploys, Databricks jobs, any queued or triggered run). Pi polls \`check\` in the background and sends you a message when the run finishes, so end your turn instead of polling.

\`check\` is a read-only bash command whose exit code reports the run: 0 passed, 1 failed, ${PENDING_EXIT} still running. Any other code counts as a broken check. The last command in a pipeline decides the code, so do not use \`set -o pipefail\`. The check runs once straight away; if the run already finished you get the result back and no watch is registered.

Examples:
- GitHub Actions run: gh run view <run_id> --json status,conclusion | jq -e 'if .status != "completed" then halt_error(${PENDING_EXIT}) else .conclusion == "success" end'
- Every run for a commit (push CI, deploy after merge): gh run list --commit <sha> --json status,conclusion | jq -e 'if length == 0 or any(.[]; .status != "completed") then halt_error(${PENDING_EXIT}) else all(.[]; .conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral") end'
- Databricks job run: databricks jobs get-run <run_id> -p <profile> -o json | jq -e 'if (.state.life_cycle_state | IN("TERMINATED", "SKIPPED", "INTERNAL_ERROR") | not) then halt_error(${PENDING_EXIT}) else .state.result_state == "SUCCESS" end'`;

export default function (pi: ExtensionAPI) {
    let ui: ExtensionContext["ui"] | undefined;
    /** Successful shell commands this prompt that look like they started background work. */
    let launches: string[] = [];
    let watchedThisPrompt = false;
    let nudged = false;

    const watcher = createWatcher({
        exec: (command, args, options) => pi.exec(command, args, options),
        onChange: (watches) => ui?.setStatus(STATUS_KEY, watches.length ? `👀 watching ${watches.length}` : undefined),
        wake: (watch, ending, message, triggerTurn) => {
            // nextTurn holds the message for the user's next prompt, so a queued follow-up cannot bypass the limit.
            pi.sendMessage(
                { customType: STATUS_KEY, content: message, display: true, details: { id: watch.id, label: watch.label, ending } },
                triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { deliverAs: "nextTurn" },
            );
            // Only the limit case notifies: nothing else would show that pi stopped and is waiting for you.
            if (!triggerTurn) ui?.notify(`Watch #${watch.id} "${watch.label}" ${ending}. Auto-continue limit reached; pi is waiting for you.`, "warning");
        },
    });

    pi.registerTool({
        name: "watch_workflow",
        label: "Watch workflow",
        description: DESCRIPTION,
        promptGuidelines: [
            "When an action starts work that keeps running after the command returns (CI after a push or PR, a deploy after a merge, a Databricks job run, anything queued or triggered), start it without blocking where the tool allows (for example `--no-wait`), then call watch_workflow for each run. Do not poll or block on it yourself.",
            "After calling watch_workflow, end your turn unless other work remains; pi wakes you when the run finishes.",
        ],
        parameters: Type.Object({
            label: Type.String({ description: "Short name shown to the user, for example \"CI for feat/x\"" }),
            check: Type.String({ description: `Read-only bash command: exit 0 passed, 1 failed, ${PENDING_EXIT} still running` }),
            on_success: Type.String({ description: "What to do when it passes, in terms of the user's request" }),
            on_failure: Type.String({ description: "What to do when it fails, for example how to fetch the failure logs" }),
            interval_seconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 600, default: 30 })),
            timeout_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 720, default: 120 })),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            watchedThisPrompt = true;
            const { outcome, output, watch } = await watcher.start({
                label: params.label,
                check: params.check,
                onSuccess: params.on_success,
                onFailure: params.on_failure,
                cwd: ctx.cwd,
                intervalMs: (params.interval_seconds ?? 30) * 1_000,
                timeoutMs: (params.timeout_minutes ?? 120) * 60_000,
            });
            if (outcome === "broken") {
                throw new Error(`The check exited with a code other than 0, 1 or ${PENDING_EXIT}, so no watch was registered. Output:\n${output}`);
            }
            const text = watch
                ? `Watching #${watch.id} "${watch.label}" every ${watch.intervalMs / 1_000}s for up to ${watch.timeoutMs / 60_000} min. You will get a message when it finishes.`
                : `The run already ${outcome}, so no watch was registered. Act on it now. Output:\n${output}`;
            return { content: [{ type: "text", text }], details: { id: watch?.id, outcome } };
        },
    });

    pi.registerCommand("watches", {
        description: "List workflow watches, or cancel one with /watches cancel <id|all>",
        handler: async (args, ctx) => {
            const [action, target] = args.trim().split(/\s+/);
            if (action === "cancel") {
                const id = target === "all" ? "all" : Number(target);
                if (id !== "all" && !Number.isInteger(id)) return ctx.ui.notify("Usage: /watches cancel <id|all>", "warning");
                const cancelled = watcher.cancel(id);
                return ctx.ui.notify(cancelled ? `Cancelled ${cancelled} watch(es)` : `No watch ${target}`, cancelled ? "info" : "warning");
            }
            if (action) return ctx.ui.notify("Usage: /watches [cancel <id|all>]", "warning");
            const watches = watcher.list();
            ctx.ui.notify(watches.length ? watches.map((w) => `• #${w.id} ${w.label}`).join("\n") : "No active watches", "info");
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        ui = ctx.hasUI ? ctx.ui : undefined;
    });

    pi.on("session_shutdown", async () => {
        watcher.dispose();
        ui = undefined;
    });

    pi.on("input", async (event) => {
        if (event.source !== "extension") watcher.resetAutoWakes();
    });

    pi.on("before_agent_start", async () => {
        launches = [];
        watchedThisPrompt = false;
        nudged = false;
    });

    pi.on("tool_result", async (event) => {
        if (event.toolName !== "bash" || event.isError) return;
        const command = String(event.input.command ?? "");
        const output = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        if (startedBackgroundWork(command, output)) launches.push(command);
    });

    pi.on("agent_before_settle", async (event) => {
        if (nudged || watchedThisPrompt || !launches.length) return;
        if (event.outcome !== "completed" || event.continue || !event.context.canContinue) return;
        nudged = true;
        return {
            entries: [...event.entries, { type: "custom_message", customType: `${STATUS_KEY}-nudge`, content: nudgeMessage(launches), display: true }],
            continue: true,
        };
    });
}
