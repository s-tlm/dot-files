---
name: jira
description: Create (and update) Jira tickets in the easygo-group DATA project with the user's conventions pre-applied - epic scan, current DE sprint, assignee, both team fields, story points. Use whenever the user asks to create, file, or raise a Jira ticket, or to update/close existing ones.
---

# Jira tickets (easygo-group / DATA)

Create tickets with the Atlassian MCP tools using the conventions
below. They were set by the user and apply unless the request says
otherwise.

## Fixed identifiers

- cloudId: `259f7d3c-24cd-4c78-ab7b-0e6c4d5c3209`
  (https://easygo-group.atlassian.net)
- Project: `DATA` (Data Team). Default issue type: `Task`.
- Assignee: the current user. Their accountId is in the `context.
  atlassianAccountId` of any MCP response (verify it matches the
  session user via `atlassianUserInfo` if unsure).

## Custom fields (set ALL of these on every ticket)

| Field | ID | Value |
|---|---|---|
| Team (platform) | `customfield_10001` | `"09240176-88b5-4f2e-bc79-111f9d927109"` (Data Engineering) |
| Data Team (select) | `customfield_15032` | `{"id": "41540"}` (Data Engineering) |
| Sprint | `customfield_10020` | numeric id of the active DE sprint (see below) |
| Story Points | `customfield_10045` | number, uses the Fibonacci scale. NEVER use `customfield_10016` (inactive twin) |
| Epic | `parent` | `{"key": "<EPIC>"}` |
| Original estimate | `timetracking` | `{"originalEstimate": "4h"}`, matched to Story Points (see below) |

Pass these via `additional_fields` on create, or `fields` on edit.

## Procedure

1. **Epic**: if the user names one, use it. Otherwise scan open epics
   (`project = DATA AND issuetype = Epic AND statusCategory != Done`)
   and pick the clearly relevant one; if none is clear, ask.
   Databricks platform work belongs under `DATA-2507` (Databricks
   Platform Rollout). If the user asks to create one, create it.
2. **Sprint**: find the active Data Engineering sprint by searching
   `project = DATA AND sprint in openSprints()` with fields
   `["customfield_10020"]` and picking the sprint whose name contains
   `Data Platform Sprint` with `state: active`. Add to the sprint by default;
   skip only if the user says backlog.
3. **Create** with `createJiraIssue` (`contentFormat: markdown`),
   setting summary, description, assignee, original estimate, and all
   custom fields in one call.
4. **Verify**: `getJiraIssue` with the custom field IDs afterwards -
   create screens can silently drop fields. `getJiraIssue` doesn't
   return `timetracking`, so read it with `searchJiraIssuesUsingJql`
   (`jql: "key = <KEY>"`, `fields: ["timetracking"]`, `view: "full"`).
   Re-apply any that are missing with `editJiraIssue`.
5. **Report** the ticket key and browse URL
   (`https://easygo-group.atlassian.net/browse/<KEY>`).

## Description style

Same rules as PR descriptions: short prose intro (one or two
sentences), then a small bullet list for scope or changes; each
bullet one or two sentences. Never any self-mention. Link related
PRs, tickets, and repos inline. Australian spelling. For tickets that
record completed work, open with "Completed." and include a
"Verified:" line stating the evidence.

## Story Points

All tasks should have an explicit story point estimate. If the user
gives one, use it. Otherwise estimate one. Story points use the Fibonacci scale
and measure relative effort, not time.

Also set an original estimate: how long you expect the ticket to
take. Use Jira duration format (`30m`, `2h`, `1d 4h`, `1w`). This site
counts 1d as 8h and 1w as 5d. Keep the estimate inside the band for
the ticket's story points. If it falls outside, revisit one of them:

| Story Points | Original estimate |
|---|---|
| 1 | up to 4h |
| 2 | over 4h, up to 1d |
| 3 | over 1d, up to 2d |
| 5 | over 2d, up to 1w |
| 8 | over 1w, up to 2w |
| 13 | over 2w. Suggest splitting the ticket |

## Status transitions

- Move to Done with `transitionJiraIssue`, transition id `31`
  (confirm with `getTransitionsForJiraIssue` if the workflow ever
  changes; other known ids: To Do `11`, In Progress `21`, Review `3`,
  Blocked `2`).
- Tickets for already-finished work: create, then transition to Done.
- After every move to Done, log the time spent (see the next section).
- Done tickets remain editable (fields can still be updated).

## Time spent

When you close a ticket, log the working time it spent in In Progress
or Review as a worklog. Only Monday to Friday, 09:00 to 17:00 Sydney
time counts, so a work day is 8h. Time in Blocked, To Do, or any other
status doesn't count.

1. Read every status change with `executeRead({ name:
   "listJiraIssueChangelogs", cloudId, inputs: { issueIdOrKey } })`,
   paging from `startAt: 0`. Keep each `status` item as
   `{"at": <entry created>, "to": <item toString>}`, oldest first.
2. Pipe that JSON array into
   `uv run ~/.agents/skills/jira/work_time.py`. It prints
   `timeSpent` (Jira duration), `seconds`, and `started` (the first
   move into In Progress or Review).
3. Check for existing worklogs with `executeRead({ name:
   "listJiraIssueWorklogs", cloudId, inputs: { issueIdOrKey } })`. If
   there are any, show them and ask before logging, so time isn't
   counted twice.
4. If `seconds` is `0` (the ticket never went In Progress or Review,
   or only outside working hours), ask the user how long it took.
5. Log it with `executeWrite({ name: "addOrEditJiraIssueWorklog",
   cloudId, inputs: { issueIdOrKey, timeSpent, started, comment:
   "Working time in In Progress and Review." } })`.
6. Confirm `timetracking.timeSpent` with `searchJiraIssuesUsingJql`
   (`fields: ["timetracking"]`, `view: "full"`).

## Gotchas

- JQL search results overflow the context easily; the tool saves big
  results to a file - extract with `jq` via Bash instead of reading,
  or use `searchResultMode: "count"` when only a count is needed.
- The `names` expansion on `getJiraIssue` maps customfield IDs to
  display names when a field ID is in doubt.
- `additional_fields` values must be typed correctly: Sprint is a
  bare number, Story Points a bare number, Data Team an option object
  `{"id": "41540"}`, platform Team a bare string id, and
  `timetracking` an object `{"originalEstimate": "<duration>"}`.
