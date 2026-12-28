import { setTimeout as delay } from "node:timers/promises";
import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHANNEL, createListener, openTab } from "./on-call.ts";

const TOOL = "listen_for_data_requests";
const STATUS_KEY = "on-call";
const POLL_MS = 60_000;
/** Failed polls in a row before you're told, so one network blip or laptop sleep stays quiet. */
const ALERT_AFTER = 3;

export default function (pi: ExtensionAPI) {
    let listening: AbortController | undefined;
    const deactivate = () => {
        const active = pi.getActiveTools();
        if (active.includes(TOOL)) pi.setActiveTools(active.filter((name) => name !== TOOL));
    };

    // A tool, because only tools can call MCP servers. It runs until /on-call off, so polling costs no model turns.
    pi.registerTool({
        name: TOOL,
        label: "On call",
        description: "Listen to #squad-data and open a peon session for each new data engineering request. Runs until the user stops it.",
        exposure: "model-only",
        defaultActive: false,
        reachesTools: () => ["mcp__slack"],
        parameters: Type.Object({}),
        async execute(_id, _params, signal, onUpdate, ctx) {
            const workspace = process.env.HERDR_WORKSPACE_ID;
            if (!workspace) throw new Error("Run /on-call inside Herdr.");
            if (listening) throw new Error("Already listening.");
            const controller = new AbortController();
            listening = controller;
            const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

            const counts = { opened: 0, skipped: 0, failed: 0 };
            const lines: string[] = [];
            const result = (heading: string) => ({
                content: [{ type: "text" as const, text: [heading, ...lines].join("\n") }],
                details: { ...counts },
            });
            const show = (problem?: string) => {
                const summary = `${counts.opened} opened, ${counts.skipped} skipped${counts.failed ? `, ${counts.failed} failed` : ""}`;
                ctx.ui.setStatus(STATUS_KEY, `on call: ${problem ?? summary}`);
                onUpdate?.(result(problem ? `Listening to #squad-data. ${problem}` : "Listening to #squad-data."));
            };
            const alert = (title: string, body: string) => {
                ctx.ui.notify(`${title}: ${body}`, "error");
                void pi.exec("herdr", ["notification", "show", title, "--body", body, "--sound", "request"], { timeout: 5_000 });
            };
            const slack = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
                const outcome = await ctx.executeTool(`mcp__slack__${tool}`, args, { signal: stop });
                // structuredContent holds the whole MCP result; `content` is cut at 20 KB for the model.
                const full = outcome.result.structuredContent as typeof outcome.result | undefined;
                const text = (full ?? outcome.result).content.map((part) => (part.type === "text" ? part.text : "")).join("");
                if (outcome.isError) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
                return JSON.parse(text);
            };
            const messages = async (tool: string, args: Record<string, unknown>) => {
                const { messages } = await slack(tool, { channel_id: CHANNEL, limit: 100, response_format: "detailed", ...args });
                if (typeof messages !== "string") throw new Error(`${tool} returned an unexpected response.`);
                return messages;
            };
            const firstName = async (userId: string | undefined, fallback: string) => {
                if (!userId) return fallback;
                try {
                    const profile = await slack("slack_read_user_profile", { user_id: userId });
                    return /^Real Name: (.+)$/m.exec(String(profile.result))?.[1] ?? fallback;
                } catch {
                    return fallback; // A tab named after the display name beats a dropped request.
                }
            };

            const listener = createListener({
                readChannel: (oldest) => messages("slack_read_channel", oldest ? { oldest } : {}),
                readThread: (ts) => messages("slack_read_thread", { message_ts: ts }),
                open: async (request) =>
                    openTab(
                        pi.exec.bind(pi),
                        { ts: request.ts, name: await firstName(request.userId, request.displayName) },
                        { workspace, cwd: ctx.cwd },
                    ),
                log: (outcome, line) => {
                    counts[outcome]++;
                    lines.push(`${new Date().toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" })} ${outcome}: ${line}`);
                    if (lines.length > 20) lines.shift();
                    if (outcome === "failed") alert("On-call request needs you", line);
                    show();
                },
            });

            try {
                await listener.start();
                show();
                let failures = 0;
                while (!stop.aborted) {
                    await delay(POLL_MS, undefined, { signal: stop });
                    try {
                        await listener.poll();
                        if (failures) show();
                        failures = 0;
                    } catch (error) {
                        if (stop.aborted) break;
                        const message = error instanceof Error ? error.message : String(error);
                        failures++;
                        show(`Slack check failed ${failures} time(s) in a row: ${message}`);
                        if (failures === ALERT_AFTER) alert("On call can't read Slack", message);
                    }
                }
            } catch (error) {
                if (!stop.aborted) throw error;
            } finally {
                listening = undefined;
                ctx.ui.setStatus(STATUS_KEY, undefined);
            }
            return { ...result("Stopped listening to #squad-data."), terminate: true };
        },
    });

    pi.registerCommand("on-call", {
        description: "Listen to #squad-data and open a peon tab for each new request. /on-call off stops it.",
        getArgumentCompletions: (prefix) => ("off".startsWith(prefix) ? [{ value: "off", label: "off" }] : null),
        handler: async (args, ctx) => {
            const action = args.trim();
            if (action === "off") {
                if (!listening) return ctx.ui.notify("On call isn't on.", "info");
                listening.abort();
                return ctx.ui.notify("On call off. Open request tabs keep running.", "info");
            }
            if (action) return ctx.ui.notify("Usage: /on-call [off]", "warning");
            if (listening) return ctx.ui.notify("Already on call.", "info");
            if (!ctx.isIdle()) return ctx.ui.notify("Run /on-call when the session is idle.", "warning");
            if (!process.env.HERDR_WORKSPACE_ID) return ctx.ui.notify("Run /on-call inside Herdr.", "error");
            pi.setActiveTools([...new Set([...pi.getActiveTools(), TOOL])]);
            pi.sendUserMessage(`Call ${TOOL} now. Don't do anything else.`);
        },
    });

    pi.on("session_start", deactivate);
    pi.on("agent_settled", deactivate);
    pi.on("session_shutdown", () => listening?.abort());
}
