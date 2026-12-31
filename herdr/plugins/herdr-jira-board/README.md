# Herdr Jira board

Browse your Jira board's active sprint in a floating pane. The TUI renders a full-width search bar and footer, an aligned ticket table and a right-hand preview. fzf provides local fuzzy matching and small selection dialogs. Browsing and ticket edits use Jira REST through Node's built-in `fetch`, without a language-model request. Peon still uses Atlassian MCP in the spawned pi pane.

## Install

You need Node 22 or later, fzf 0.74.5 or later, Herdr 0.9.5 or later and pi with the `peon` extension from `pi/extensions/peon`. The installed version was checked against Herdr protocol 22. Dispatch also needs Git.

The plugin lives in your dotfiles at `herdr/plugins/herdr-jira-board`. `herdr plugin link` points Herdr at that folder, so pulling your dotfiles updates the plugin.

On each machine, run:

```sh
cd ~/Dotfiles/herdr/plugins/herdr-jira-board
npm ci --ignore-scripts
npm test
herdr plugin link "$PWD"
```

The tests use Node's built-in test runner. On macOS, the terminal integration tests also use `uv` and Python's standard library to drive a private pseudo-terminal.

In `~/.config/herdr/config.toml`, add this binding without replacing your existing bindings:

```toml
[[keys.command]]
key = "prefix+j"
type = "shell"
command = '"$HERDR_BIN_PATH" plugin action invoke open --plugin herdr-jira-board'
description = "Jira board"
```

Keep `prefix+k` unchanged. Reload your Herdr configuration only after the checks pass. The open action captures the originating workspace, pane and directory before opening the popup through the socket API. Open the action rather than the pane entrypoint directly.

## Authenticate

Use a normal Jira API token without scopes only if your organisation permits it. This token has broader access than a scoped token and follows your account's Jira permissions. If policy blocks it, stop rather than switching authentication methods. Never paste your token into chat, a command argument or a configuration file.

1. In your [Atlassian account](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/), create an API token without scopes and choose an expiry date. If you've already stored a normal token in Keychain, keep it; you don't need a replacement for this endpoint change.
2. Run `npm run auth` once. If `~/.config/herdr/plugins/config/herdr-jira-board/config.json` doesn't exist, the plugin creates it with an empty template and stops. It uses `$XDG_CONFIG_HOME/herdr/plugins/config/herdr-jira-board/config.json` instead when you set `XDG_CONFIG_HOME`. The plugin creates the directory with mode `0700` and the file with mode `0600`, and never overwrites an existing file.
3. Fill in every key in the configuration file. The file accepts only these five keys:

   ```json
   {
     "email": "your-email@example.com",
     "site": "https://example.atlassian.net",
     "board": 11,
     "project": "TEAM",
     "storyPointsField": "customfield_10000"
   }
   ```

   | Key | Value |
   | --- | --- |
   | `email` | Your Atlassian account email. It's also the Keychain account name. |
   | `site` | Your Jira Cloud URL in the form `https://<subdomain>.atlassian.net`, without a path, port, query or credentials. The plugin sends Basic authentication only to this site. |
   | `board` | Your board ID, a positive whole number. You'll find it in the board URL after `/boards/`. |
   | `project` | Your project key, such as `TEAM`. Only tickets in this project are browsed, edited or dispatched. |
   | `storyPointsField` | The custom field ID that your board uses for estimation, such as `customfield_10000`. `npm run auth` fails if the board uses a different field. |

   Never put your token in this file. The plugin rejects any other key.

4. In your own terminal, store the token in Keychain. Replace the email, keep `-w` as the last argument and enter the token at the password prompt. Don't append the token to the command:

   ```sh
   security add-generic-password -a 'your-email@example.com' -s 'herdr-jira-board' -w
   ```

5. Run `npm run auth` again. This reads the Keychain entry and verifies your identity, board configuration, saved filter and sprint metadata. macOS may ask you to allow Keychain access; the plugin doesn't open an OAuth browser or change pi's credentials.
6. Run `node bin/herdr-jira-board.mjs check`. This read-only check resolves the current scope, fetches every search page and prints the ticket count. It doesn't open a worker pane or test write permissions.

The plugin retrieves the token with `/usr/bin/security find-generic-password`, capturing its stdout in memory. It sends Basic authentication directly to your configured Jira site. Browse links use the same site. The scoped-token gateway isn't used. Requests reject redirects without forwarding credentials.

To rotate the token, create a replacement normal API token, then run the storage command with `-U` before the other options. Keep `-w` last so the replacement is entered at the prompt. Run `auth` and `check`, then revoke the old token. A `401` can mean a rejected or expired token; a `403` can mean missing Jira permissions or a policy restriction. If access fails, stop rollout. Don't bypass policy.

## Required permissions

You need access to the board and saved filter, Browse projects and any issue-security access. Edits also need the relevant Edit issues, Transition issues and Add comments permissions. No granular token scopes are configured for a normal token; its access is bounded by your account permissions and organisation policy, not by this plugin's narrower board query.

Sources: [Basic authentication](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/) and [API-token management](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/).

## Browse tickets

The board, project and site come from your configuration file. Each refresh resolves the board's saved filter and the active sprint again. Queries intersect your configured project, that filter and that sprint. Completed tickets remain visible. Filters never widen that scope.

If there are no active sprints or more than one, the browser shows an explicit empty state. Resolve the ambiguity in Jira and press `r`; it never picks a sprint silently.

The search bar and footer span the full pane, with thin separators and muted key-label hints matching herdr-bar. The table has aligned **Ticket ID**, **Created**, **Name**, **Status** and **Assignee** headers. **Created** shows the ticket's creation date as `YYYY-MM-DD`, in Jira's time zone. **Name** shows the Jira summary. The sorted column's heading shows `▼`. Long values use an ellipsis without shifting adjacent columns; actions always use the original ticket key.

A `●` before a ticket's status means that a worktree of the repository you opened the board from has a branch containing its key, such as `data-123/fix-loader` or `feat/data-123`. This includes worktrees you made by hand. Matching ignores case and uses whole numbers, so `DATA-12` doesn't match `data-123`. A worktree in the middle of a rebase or bisect counts as being on the branch it returns to. The pending (`◌`) and uncertain (`!`) [write markers](#update-jira) take priority over `●`. Outside a Git repository, the board shows no markers and no alert. The markers load when the board opens, when you press `r` and after a dispatch. If the worktree list can't load, the board shows an alert and keeps working.

Colours show each ticket's state and age. They use Catppuccin Mocha 24-bit colours, matching the Herdr theme:

| Item | Colour |
| --- | --- |
| Blocked | Bold red |
| In Progress | Yellow |
| Review | Mauve |
| To Do | Blue |
| Backlog | Grey |
| Done | Green, with the whole row dimmed |
| Other statuses | The colour of the Jira category: blue for to do, yellow for in progress, green for done |
| Created 0 to 7 days ago | Teal |
| Created 8 to 30 days ago | Default text |
| Created 31 to 90 days ago | Peach |
| Created over 90 days ago | Red, except on Done rows |
| Your tickets' assignee | Lavender |
| Unassigned | Grey |

The line under the search bar starts with coloured counts for each status, ordered Blocked, In Progress, Review, To Do, Backlog, Done, then any others. The preview's Status line uses the same colour. Status names match case-insensitively; a renamed status uses its category's colour. Set `NO_COLOR` to any non-empty value for the plain board.

Use `/` to edit the query, including action letters. `Enter` or `Esc` returns to navigation without hiding your query. Narrow footers omit whole lower-priority hints while retaining the quit hint. The preview appears only when the table still fits at full width, from about 105 columns. Press `p` to hide or show it; the table then uses the full width. The board remembers this choice next time you open it. Narrower panes show the table alone; panes under 56 columns ask you to widen them.

| Key | Action |
| --- | --- |
| `j` / `k` | Highlight the next or previous ticket. The arrow keys also work, and they're the only way to move while searching. |
| `g` / `G` | Jump to the first or last ticket. |
| `Ctrl+d` / `Ctrl+u` | Move half a page down or up. |
| `/` | Enter fuzzy search. Action letters become query text. |
| `f` | Cycle the sort through every column, left to right: ticket ID, created date, name, status, then assignee, each descending. Ticket IDs sort by number. Missing values sort last. Status sorts Done, then in-progress, then to-do categories, then by name. The sort replaces search ranking, and the board remembers it next time you open it. |
| `Enter` / `Esc` in search | Return to navigation without running an action. |
| `a` | Filter by all assignees, yourself, unassigned or an account ID. |
| `d` | Open the ticket's worktree if it has one. Otherwise, start peon in a new Herdr-managed worktree. |
| `e` | Edit the ticket. Choose **Ticket** to set Fibonacci story points, including zero, **Comment** to write a multiline comment, or **Status** to choose an available workflow transition. |
| `o` | Open the highlighted ticket in your default browser. |
| `p` | Hide or show the preview. |
| `r` | Reload the board filter, sprint, tickets and worktree markers in the background. The board stays open. |
| `J` / `K` | Scroll the preview by a line. `Shift+Up` / `Shift+Down` also work, including while searching. |
| `Alt+j` / `Alt+k` | Scroll the preview by a page. |
| `q` / `Esc` in navigation | Close the browser. |

The preview includes the description, story points, reporter, assignee and status. Duplicate display names remain distinct in the assignee picker. Search text, the filter and the highlighted ticket survive actions where possible.

The board saves your preview choice, sort and assignee filter to `${XDG_STATE_HOME:-~/.local/state}/herdr-jira-board/view.json` whenever you change them, and restores them when it opens. The search text and highlighted ticket always start fresh, so the board opens at the top with no search. The file is private (mode `0600`) and holds no ticket content. A missing or broken file, or an invalid value, falls back to the default for that value. If saving fails, the board carries on without saving and doesn't show an error. Delete the file to reset your view.

## Start work

Press `d` to work on the highlighted ticket in the repository of the directory captured from your originating pane when you opened the board. There's no directory picker or repository inference from ticket text. To use a different directory, change directory in your pane and reopen the board.

The ticket's worktree and its branch name are the only dispatch state. What `d` does depends on whether the ticket already has a worktree.

### Open an existing worktree

If the ticket has a worktree, `d` opens or focuses it in Herdr and closes the board. It doesn't start an agent, send a prompt or check Jira. A newly opened workspace gets the same `<ticket key> - <summary>` name as a dispatch, and one that's already open keeps its name. If several worktrees match, the board uses the one on the branch that a dispatch would create. If none of them is on that branch, it lists their paths and stops. If you deleted the checkout folder by hand, the board stops and tells you to run `git worktree prune`.

### Start a new dispatch

If the ticket has no worktree, the board checks the ticket's Jira scope. Herdr then creates `<project>-<number>/<summary>`, such as `data-123/fix-the-loader`, from your checkout's committed `HEAD`. The summary part is in lower case with hyphens, and holds up to 50 characters. Peon names its own branches the same way. The plugin checks that the new checkout is at that commit before pi starts. Herdr registers and groups the worktree workspace automatically, names it `<ticket key> - <summary>`, such as `DATA-123 - Fix the loader`, and puts the checkout in `<repository>/<branch>` under your configured `worktrees.directory`, or `~/.herdr/worktrees/` by default. The folder name uses `-` for the `/` in the branch, such as `data-123-fix-the-loader`. Pi starts in the new workspace's root pane without changing your focus, and the board stays open.

If that branch already exists without a worktree, what happens depends on its commits:

- **Same commit as `HEAD`:** dispatch reuses the branch.
- **Behind `HEAD`:** dispatch deletes the branch and creates it again from `HEAD`. If Git refuses the delete, dispatch stops.
- **Commits that aren't in `HEAD`:** dispatch stops. Inspect the branch, then delete it with `git branch -D` if you don't need it. A squash-merged branch falls into this case.

Dispatch needs a Git repository, and outside one it stops with an error. For other work, start pi yourself and run `/peon <ticket key>`. A bare repository works if its `HEAD` resolves to a commit; an unborn repository doesn't.

Git refuses to create the same branch twice or check it out in two worktrees, so you get one dispatch per ticket and repository, across workspaces. If you rename a branch and drop the ticket key, the board no longer recognises its worktree, and `d` can start a second dispatch.

Uncommitted edits and untracked files stay in your original checkout. The plugin doesn't fetch, copy those files or remove worktrees after failures. Use repositories you've verified: normal Git hooks and checkout filters can run during creation. The plugin never grants Git trust automatically.

Missing directories, permission or trust failures, and unknown API failures stop dispatch rather than falling back to another directory or your focused pane. The board shows dispatch and write failures in red under the search bar.

A new pane's shell can still be initialising after Herdr creates the worktree. The plugin retries startup only when Herdr explicitly returns `agent_pane_busy`, which sends no input and reserves no name. Shell eligibility and pi readiness share a 30-second deadline; timeouts, socket failures and other startup errors are never retried. The plugin then submits `/peon` with the ticket key and URL. Once Herdr acknowledges submission, you return to the board while peon continues in the background. The board doesn't wait for peon's task or plan to finish. Peon must read current details and all comments through Atlassian MCP. It uses the prepared worktree and branch rather than treating that fresh branch as existing work or creating another. Dispatch authorises read-only intake and planning, not code changes, Jira top-ups or automatic reassignment. You must approve the resulting plan separately.

If creation, startup or prompt delivery fails or times out, the board shows the stage it stopped at and resends nothing. Press `d` again. If Herdr created the worktree, the board opens it, and you can start pi or run `/peon <ticket key>` there yourself. Otherwise the board starts a new dispatch.

### Remove a dispatch

To remove a dispatch:

1. Stop the agent in the ticket's workspace, but keep the workspace open. If you've already closed the workspace, press `d` on the ticket to reopen it.
2. Run `herdr worktree list` and note the workspace's `open_workspace_id`.
3. Run `herdr worktree remove --workspace <id>`. This deletes the checkout and closes the workspace, but keeps the branch. Herdr refuses to remove a checkout with uncommitted changes unless you add `--force`.

`git worktree remove` also deletes the checkout, but it can leave an agent running.

The state folder, `${XDG_STATE_HOME:-~/.local/state}/herdr-jira-board/`, holds only `view.json`. Earlier versions left `*.jsonl` dispatch records there. The plugin ignores them, and you can delete them.

## Update Jira

Every edit starts from the `e` menu. Every write requires a submit/cancel confirmation showing the ticket and proposed change. Before each write, a search checks that the ticket is still in the board filter and sprint from the last refresh. A new dispatch checks a freshly loaded scope. If the sprint closes while the board is open, writes still pass this check until you press `r`.

After you submit, the board reopens at once with the change applied and sends the write in the background. Writes run one at a time, in order. While a write is in flight, its Status cell shows `◌` and the line under the search bar shows the number pending. When Jira confirms the write, the board reads the ticket back, so any field a workflow changed also shows. What happens when a write fails depends on the failure:

| Failure | What the board does |
| --- | --- |
| Jira rejects the write (HTTP 4xx), or the ticket left the sprint | Rolls back the change and shows the reason in red. |
| The outcome is unknown (timeout, network error, HTTP 5xx, unreadable response) | Reads the ticket back and shows what Jira holds. If that read fails too, it keeps your value and marks the ticket `!` until the next refresh. |
| Jira accepted the write, but the read-back failed | Keeps your value and shows a red note. |

If you quit with writes pending, the board waits for them. A failure that arrives after the board closes prints before the pane exits. Killing the process with writes pending leaves their outcome unknown; check Jira.

Status changes load the transitions available when you open the picker, after any pending writes finish. If a transition needs required fields, the plugin names them and asks you to complete it in Jira. A transition that's no longer available is rejected by Jira and rolled back. Points updates change only your configured `storyPointsField` and confirm the stored value with a read-back. Comments use the issue comment endpoint with an Atlassian Document Format (ADF) body, never a description replacement or transition update. Each typed line becomes an ADF paragraph, including blank lines; Markdown characters remain literal text.

The comment editor is the executable named by `VISUAL`, then `EDITOR`, or `vi`. Set it to an executable path without shell arguments. A cancelled or failed comment keeps its draft for the current browser session. The draft is deleted only after Jira accepts the comment, and you can't start another comment on the same ticket until the first one finishes. Closing the browser removes drafts and previews, so copy a draft before closing if you need it later.

Writes are never retried automatically. Rate-limited reads allow at most two retries within a 30-second request budget and honour `Retry-After`; each attempt has a 10-second timeout. If a write times out or returns an unreadable result, inspect Jira before repeating it. Changes other people make appear only after you press `r`.

## Privacy and limits

Ticket bodies stay in memory and private session files, removed on normal exit or a handled termination signal. Content is stripped of terminal control sequences. A forced kill or power loss can leave a private `herdr-jira-board-*` directory in your system temporary directory; remove it after confirming no browser session uses it.

The plugin doesn't provide backlog browsing, other boards, arbitrary JQL, ticket creation, general worktree browsing/removal, an MCP browser fallback or a provider framework.

## Dependencies

The browser uses `@mariozechner/pi-tui` `0.73.1` for terminal painting, input editing and Unicode widths. That version supports Node 22.15. Its npm name is deprecated after a namespace move, but the successor package requires Node 22.19 or later. A tested cleanup guard handles its delayed keyboard-protocol startup callback, and inherited terminal debug logging is disabled to keep ticket descriptions out of log files.
