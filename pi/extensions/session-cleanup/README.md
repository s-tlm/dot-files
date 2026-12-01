# Session cleanup

Run `/cleanup` from an idle session to review the branches, worktrees and Jira issues linked to the current conversation. Check the list before selecting **Clean up and close**. Work not recorded in the conversation won't be discovered automatically.

Cleanup removes only local Git branches and linked worktrees. It leaves your primary checkout, the worktree in use, dirty or locked worktrees, and commits Git can't prove were merged into the default branch. This includes squash merges that Git can't verify by ancestry. It never prunes the repository or force-deletes a branch.

Jira cleanup uses your configured `atlassian` MCP server. An issue needs a full Jira URL and an available transition to **Done**. If cleanup stops partway through, the session stays open and reports what changed. Your saved conversation is kept when the session closes.

## Run the tests

```bash
node --experimental-strip-types --test cleanup.test.ts
```
