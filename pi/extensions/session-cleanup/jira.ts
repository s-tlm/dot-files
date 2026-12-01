import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const TOOL_PREFIX = "mcp__atlassian__";

function object(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export async function planJira(execute: ExtensionToolContext["executeTool"], url: string) {
    const issue = new URL(url);
    const [, key] = /^\/browse\/([A-Z][A-Z0-9_]*-\d+)$/.exec(issue.pathname) ?? [];
    if (!key || issue.href !== url || !/^https:\/\/[a-z0-9-]+\.atlassian\.net$/.test(issue.origin)
        || issue.username || issue.password || issue.search || issue.hash) {
        throw new Error("Use a full HTTPS Jira issue URL, without parameters.");
    }
    const target = { cloudId: issue.origin, issueIdOrKey: key };
    async function call(tool: string, args: Record<string, unknown>) {
        const result = await execute(TOOL_PREFIX + tool, args);
        const payload = object(result.result.structuredContent);
        const detail = result.result.content.find((part) => part.type === "text")?.text;
        if (result.isError || payload.isError) {
            throw new Error(`${key}: ${tool} failed${detail ? `: ${detail.slice(0, 500)}` : "."}`);
        }
        if (payload.structuredContent) return object(object(payload.structuredContent).data);
        try {
            return object(object(JSON.parse(detail ?? "")).data);
        } catch {
            throw new Error(`${key}: ${tool} returned an unexpected response.`);
        }
    }
    async function status() {
        const data = await call("getJiraIssue", { ...target, fields: ["status"] });
        const status = object(object(data.fields).status);
        if (data.key !== key || typeof status.name !== "string") throw new Error(`Could not verify Jira status for ${key}.`);
        return status.name;
    }
    if (await status() === "Done") return undefined;
    const transitions = async () => {
        const { transitions } = await call("executeRead", {
            name: "listJiraIssueTransitions", cloudId: target.cloudId, inputs: { issueIdOrKey: key },
        });
        return Array.isArray(transitions) ? transitions.map(object).filter((transition) =>
            typeof transition.id === "string" && transition.isAvailable !== false && object(transition.to).name === "Done") : [];
    };
    const [done, ...other] = await transitions();
    if (!done || other.length) throw new Error(`${key} does not have a unique available transition to Done.`);
    return {
        label: `Move ${url} to Done`,
        async run() {
            if (await status() === "Done") return;
            const available = await transitions();
            if (available.length !== 1 || available[0].id !== done.id) throw new Error(`${key}'s workflow changed after the review.`);
            await call("transitionJiraIssue", { ...target, transitionId: done.id });
            if (await status() !== "Done") throw new Error(`Could not verify that ${key} moved to Done.`);
        },
    };
}
