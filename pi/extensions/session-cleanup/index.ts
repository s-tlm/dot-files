import { realpath } from "node:fs/promises";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { planGit, type Removal } from "./git.ts";
import { planJira } from "./jira.ts";

const TOOL = "apply_session_cleanup";
const singleLine = Type.String({ minLength: 1, maxLength: 1024, pattern: "^[^\\x00-\\x1f\\x7f-\\x9f]+$" });
const parameters = Type.Object({
    repositories: Type.Array(Type.Object({
        repo: singleLine,
        branches: Type.Array(singleLine, { maxItems: 20 }),
        worktrees: Type.Array(singleLine, { maxItems: 20 }),
        evidence: singleLine,
    }), { maxItems: 10 }),
    issues: Type.Array(Type.Object({ url: singleLine, evidence: singleLine }), { maxItems: 20 }),
    blockers: Type.Array(singleLine, { maxItems: 20 }),
});

const DISCOVER = `Prepare cleanup from this conversation only. The cleanup tool is the only tool available for this turn and will check the targets. Exclude resources that the conversation already shows were removed.

- List only local branches and linked worktrees used for this session's task. Cite the evidence from this session for each repository group. A branch or worktree appearing in a repository listing is not evidence. Never use a repo-wide sweep or global worktree prune. Include the linked worktree and branch this session is running in when they belong to the finished task: the tool removes them after pi exits. Never list the primary checkout as a worktree; list its branch instead and the tool will switch it to the default branch after pi exits.
- List only Jira issues this session was asked to complete or created for work now finished. Exclude tickets merely mentioned, linked epics and other people's work. Use the site's full HTTPS issue URL and cite how the issue relates to this session.
- Put unfinished work, unsafe targets and unresolved scope in blockers rather than guessing. If nothing was associated with this work, use empty arrays.

Call apply_session_cleanup once with the result. The tool will check the plan, ask for confirmation and exit only if cleanup succeeds. If it fails or is declined, report the reason and leave the session open.`;

export default function (pi: ExtensionAPI) {
    let armedSession: string | undefined;
    let cleanupCall: string | undefined;
    let afterExit: Removal[] = [];
    const disarm = () => {
        armedSession = undefined;
        cleanupCall = undefined;
        const active = pi.getActiveTools();
        if (active.includes(TOOL)) pi.setActiveTools(active.filter((name) => name !== TOOL));
    };

    pi.registerTool({
        name: TOOL,
        label: "Apply session cleanup",
        description: "Check and apply the exact cleanup plan from an active /cleanup command, after confirmation.",
        exposure: "model-only",
        defaultActive: false,
        reachesTools: (input) => input.issues && Array.isArray(input.issues) && input.issues.length ? ["mcp__atlassian"] : [],
        parameters,
        async execute(id, { repositories, issues, blockers }, signal, _update, ctx) {
            if (!armedSession || cleanupCall || armedSession !== ctx.sessionManager.getSessionId()) throw new Error("Run /cleanup first.");
            cleanupCall = id;
            const completed: string[] = [];
            const result = (text: string, isError = false, terminate = false) => ({
                content: [{ type: "text" as const, text }], details: { completed }, isError, terminate,
            });
            try {
                if (blockers.length) throw new Error(blockers.join("\n"));
                const sessionFile = ctx.sessionManager.getSessionFile();
                const protectedPaths = sessionFile ? [await realpath(sessionFile)] : [];
                const activePaths = await Promise.all([ctx.cwd, process.cwd()].map((path) => realpath(path)));
                const plan: (Removal & { evidence: string })[] = [];
                for (const group of repositories) {
                    for (const step of await planGit(pi.exec.bind(pi), group, protectedPaths, activePaths)) plan.push({ ...step, evidence: group.evidence });
                }
                for (const issue of new Map(issues.map((entry) => [entry.url, entry])).values()) {
                    const step = await planJira((name, args) => ctx.executeTool(name, args, { signal }), issue.url);
                    if (step) plan.push({ ...step, deferred: false, evidence: issue.evidence });
                }
                const preview = plan.length
                    ? plan.map(({ label, deferred, evidence }) => `${label}${deferred ? " (after pi exits)" : ""}\n  Session link: ${evidence}`).join("\n")
                    : "No resources need cleanup. Close this session?";
                signal?.throwIfAborted();
                const proceed = "Clean up and close";
                if (await ctx.ui.select(`Clean up this session?\n\n${preview}`, ["Cancel", proceed], { signal }) !== proceed) {
                    return result("Cleanup cancelled. No changes made.");
                }
                for (const step of plan.filter(({ deferred }) => !deferred)) {
                    signal?.throwIfAborted();
                    await step.run();
                    completed.push(step.label);
                }
                signal?.throwIfAborted();
                afterExit = plan.filter(({ deferred }) => deferred);
                ctx.shutdown();
                const pending = afterExit.length ? `\nAfter pi exits:\n${afterExit.map(({ label }) => label).join("\n")}` : "";
                return result(completed.length || pending ? `Cleanup complete:\n${completed.join("\n")}${pending}` : "No resources need cleanup.", false, true);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const progress = completed.length ? `\nCompleted before stopping:\n${completed.join("\n")}` : "";
                return result(`Cleanup stopped; this session is still open.\n${message}${progress}`, true);
            }
        },
    });

    // Runs once pi has stopped using the session's checkout; the TUI is gone, so report on stderr at exit.
    pi.on("session_shutdown", async (event) => {
        const steps = afterExit;
        afterExit = [];
        if (event.reason !== "quit" || !steps.length) return;
        const lines: string[] = [];
        for (const step of steps) {
            try {
                await step.run();
                lines.push(`Done: ${step.label}`);
            } catch (error) {
                lines.push(`Failed: ${step.label}\n  ${error instanceof Error ? error.message : String(error)}`);
                lines.push(...steps.slice(steps.indexOf(step) + 1).map(({ label }) => `Skipped: ${label}`));
                break;
            }
        }
        process.once("exit", () => process.stderr.write(`Session cleanup:\n${lines.join("\n")}\n`));
    });
    pi.on("session_start", disarm);
    pi.on("agent_settled", disarm);
    pi.on("tool_call", (event) => {
        if (!armedSession || (event.toolName === TOOL && !cleanupCall)) return;
        if (cleanupCall && event.parentToolCallId === cleanupCall && event.toolName.startsWith("mcp__atlassian__")) return;
        return { block: true, reason: "Only the cleanup plan can run tools during /cleanup." };
    });
    pi.registerCommand("cleanup", {
        description: "Review and remove this session's Git resources, close its Jira issues and exit",
        handler: async (args, ctx) => {
            if (!ctx.hasUI || !ctx.isIdle() || armedSession) {
                ctx.ui.notify("Run /cleanup in an idle interactive session.", "warning");
                return;
            }
            if (args.trim()) {
                ctx.ui.notify("Usage: /cleanup", "warning");
                return;
            }
            armedSession = ctx.sessionManager.getSessionId();
            pi.setActiveTools([...new Set([...pi.getActiveTools(), TOOL])]);
            pi.sendUserMessage(DISCOVER, { expandPromptTemplates: false });
        },
    });
}
