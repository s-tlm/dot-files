# Session cleanup

Run `/cleanup` from an idle session to review the branches, worktrees and Jira issues linked to the current conversation. Check the list before selecting **Clean up and close**. Work not recorded in the conversation won't be discovered automatically.

Cleanup removes only local Git branches and linked worktrees. It leaves dirty or locked worktrees and unmerged commits. A commit counts as merged when it's an ancestor of the default branch, or when `gh` shows a merged pull request into the default branch whose head is the exact local tip. The second check covers squash and rebase merges. Branches are deleted with `git branch -D` only after one of these checks passes. Cleanup never prunes the repository.

The checkout this session runs in is cleaned up after pi exits. If it's a linked worktree, cleanup removes it. If it's the primary checkout, cleanup switches it to the default branch, as long as there are no uncommitted changes, and then deletes the branch. The results print to the terminal when pi exits. Your shell will be left in the removed directory, so `cd` out of it.

Jira cleanup uses your configured `atlassian` MCP server. An issue needs a full Jira URL and an available transition to **Done**. If cleanup stops partway through, the session stays open and reports what changed. Your saved conversation is kept when the session closes.

## Run the tests

```bash
node --experimental-strip-types --test cleanup.test.ts
```
