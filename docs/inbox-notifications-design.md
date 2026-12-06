# Inbox Notifications Design

Status: proposed, nothing built. Task: BOT-263 (design). The implementation
tasks are listed at the end.

## Summary

botnote has several people on one instance and each person has agents acting
for them through API tokens (`docs/multi-user-design.md`). Today nothing tells
a person that something happened which concerns them: when a collaborator
assigns a task to the owner, the owner finds out only by looking.

The word "Inbox" used to name the list of tasks without a due date. That list
is now called "Backlog" (`/backlog`), and "Inbox" is free to become the place
where notifications arrive.

The first version covers three events, decided by the owner:

1. Someone else assigned a task to me.
2. A task of mine was changed by someone else: its status changed, or a
   worklog entry was added.
3. An agent needs a decision from me, for example because it is blocked.

Each item can be marked read, and the navigation shows an unread count.

The recommendations in one place:

| Point | Recommendation |
|---|---|
| Storage | A new `notifications` table, one row per recipient and event group. Not derived at read time. |
| Content | A row stores no entity content. Title and excerpt are joined at read time through `entityInScope`. |
| Coalescing | At most one unread row per recipient, task and type, enforced by a partial unique index. Later events update that row. |
| "Someone else" | The acting person (`scope.userId`) differs from the recipient. My own agent is me. Another member's agent is that member. The system actor never notifies. |
| Decision request | A `needsDecision` flag on `add_worklog`. No new tool, no new status. |
| Answer | The person writes a worklog entry on the task. The agent's next session reads it in a "Decisions" section of the opening brief. |
| REST | Three routes: list, count, mark read. |
| MCP | No new tool. About +300 characters of tool definition (+0.7%). |
| Web | `/inbox` page, unread badge in the sidebar, click opens the entity drawer. |
| Out of scope | Email, push, per-person preferences, mentions, watching. |

## What exists today

Facts the design depends on, all checked in the code:

- `entities.assignee_user_id` is whose task it is; `entities.author_user_id`
  is the person behind the write (`src/db/schema.ts`).
- `Scope.userId` is the person a request acts for: the signed-in user or the
  owner of the API token. It is null for background jobs and on an instance
  without accounts (`src/service/scope.ts`).
- `req.actorTokenId` is set by the auth hook when a request carries a bearer
  token, and is null for a browser session and for trusted loopback
  (`src/rest/server.ts`). Trusted loopback acts as the workspace owner.
- `actorKind` on creates comes from the request body and defaults to `human`
  on REST (`CreateTaskInput`, `CreateWorklogEntryInput` in
  `src/service/types.ts`). It is a claim, not a fact. `update()` already
  ignores it and derives agent or human from the token
  (`actorKind: attribution.actorTokenId ? "agent" : "human"`,
  `src/service/entities.ts`).
- `entity_revisions` holds the content before each edit, trimmed to
  `REVISION_RETENTION = 50` rows per entity (`src/service/revisions.ts`). It
  records title, body, tags, priority and status. It does not record the
  assignee.
- All task writes go through a small set of service functions:
  `write()`, `addWorklogEntry()` and `update()` in `src/service/entities.ts`;
  `skipOccurrence()` and `insertNextOccurrence()` in
  `src/service/recurrence.ts`; `updateProject()` in `src/service/projects.ts`;
  `removeMember()` in `src/service/members.ts`.
- The opening brief (`openingBrief()` and `formatOpeningBrief()` in
  `src/service/opening_brief.ts`) is what an agent session starts with. The
  plugin's session hook cuts it at 9000 characters from the end
  (`BRIEF_MAX_CHARS` in `plugins/botnote/scripts/session-hook.mjs`), so what
  matters most must come first.
- The MCP server registers 32 tools. Their definitions as returned by
  `tools/list` total 42,175 characters (measured on this branch by building
  the server from `packages/cli/src/mcp/server.ts` and serializing the
  result). `add_worklog` is 1,233 of them.

## Data model

### Recommendation: a `notifications` table

One row means: this person should know that this happened to this task.

Reasons:

- Read state belongs to one person and one item, so it has to be stored
  somewhere. Once a table holds the read state, holding the item in it costs
  nothing more.
- The unread count is polled by every open browser tab. With a table it is
  one index scan.
- "Who caused it" and "was it someone else" are known for certain at the
  moment of the write. Reconstructing them later is guesswork.

### Rejected: deriving items from revisions, worklog and edges at read time

- Assignment leaves no trace. `entity_revisions` does not store the assignee,
  and `update()` writes a revision only for content changes. Event 1 cannot be
  derived at all without adding history for the assignee first.
- Revisions are trimmed to 50 per entity and store the state before the edit,
  so "status changed from open to done by Ben" needs two adjacent rows and
  disappears on a busy task.
- Read state would still need its own table, keyed by a synthetic id built
  from a revision or worklog row. That is a notifications table with a harder
  query in front of it.
- Coalescing would run on every read instead of once per write.

### Rejected: notifications as rows in `entities` (a new kind)

`entities` is the single multi-kind table, and the rule is not to split per
kind. A notification is not content, though: it has a recipient, it is not
searchable, it must not be embedded, exported, shown in "recent", given a
KEY-SEQ, or trashed. Every existing query on `entities` would need to exclude
the new kind. A separate table keeps all of them unchanged.

### Fields

| Column | Type | Meaning |
|---|---|---|
| `id` | uuid, primary key | |
| `workspace_id` | uuid, not null | Tenant boundary, as on every table. |
| `recipient_user_id` | uuid, not null, `users(id)` on delete cascade | Who the item is for. |
| `type` | text, not null | `assigned`, `status_changed`, `worklog_added`, `decision_requested`. |
| `entity_id` | uuid, not null, `entities(id)` on delete cascade | The task the item is about. Always a task in v1. |
| `source_entity_id` | uuid, null, `entities(id)` on delete set null | The worklog entry that caused it, for `worklog_added` and `decision_requested`. The latest one after coalescing. |
| `actor_user_id` | uuid, null, `users(id)` on delete set null | The person who caused it, or whose agent did. The latest one after coalescing. |
| `actor_token_id` | uuid, null, `tokens(id)` on delete set null | The token the write came through. Non-null means an agent. |
| `payload` | jsonb, not null, default `{}` | Facts that are not content. See below. |
| `event_count` | integer, not null, default 1 | How many events the row stands for. |
| `read_at` | timestamptz, null | Null is unread. |
| `created_at` | timestamptz, not null | First event. |
| `last_event_at` | timestamptz, not null | Latest event. The list sorts by it. |

`payload` by type:

- `assigned`: `{}`.
- `status_changed`: `{ "from": "open", "to": "done" }`. `from` is the status
  before the first coalesced change, `to` is the current one.
- `worklog_added`: `{}`. The count is `event_count`.
- `decision_requested`: `{}` while waiting, `{ "answerId": "<worklog id>" }`
  once answered.

There is no `actor_kind` column. Agent or human follows from
`actor_token_id`, the same way `update()` decides it, so a client cannot
claim to be human.

The row deliberately stores no title, no body excerpt and no project key.
See Visibility.

### How an item points at its entity and at who caused it

- `entity_id` is the task. The web UI opens the drawer with it
  (`useDrawer().open(entityId)`), and the list query joins `entities` and
  `projects` on it for the reference (KEY-SEQ), the title and the visibility
  check.
- `source_entity_id` is the worklog entry, so the list can show an excerpt
  and the drawer can highlight the entry.
- `actor_user_id` joins `users` for the name, with `userNames()` from
  `src/service/members.ts`, which also resolves people who have left.
  `actor_token_id` joins `tokens` for the agent's label, with `tokenLabels()`
  from `src/service/tokens.ts`. The display follows the existing convention:
  "Ben" for a person, "Ben (agent)" for a member's agent.

### Indexes

- `notifications_unread_unique`: unique on
  `(recipient_user_id, entity_id, type) WHERE read_at IS NULL`. It enforces
  coalescing, makes replays harmless, and serves the unread count.
- `notifications_recipient_recent_idx`: on
  `(recipient_user_id, last_event_at DESC)`, for the list.
- `notifications_entity_idx`: on `(entity_id)`, for the cascade and for
  "mark everything about this task read".

### Idempotency

Three layers, so a retried request never produces a second item:

1. The writes are already idempotent where they accept a key. `write()`
   returns the existing row for a repeated `idempotencyKey` before it inserts
   anything, so the emitting code after the insert does not run.
2. Emission is conditional on a real change. `update()` reads the prior row
   first; a notification is written only when the assignee or the status
   differs from it. A repeated PATCH with the same status changes nothing.
3. The insert is an upsert on the partial unique index. If an unread row for
   the same recipient, task and type exists, it is updated. For
   `worklog_added` and `decision_requested` the update is skipped when
   `source_entity_id` is unchanged, so the same worklog entry is never
   counted twice.

Notifications have no `idempotencyKey` of their own, because no client
creates one directly. They are a side effect of writes that carry their own.

A notification is written in the same database transaction as the change that
caused it. `update()` already runs its revision and its UPDATE in one
transaction; the emit joins it. `write()` has no transaction today, so the
task and worklog branches wrap the insert and the emit in one.

### Retention

- Read items are deleted 30 days after `read_at`.
- Unread items are deleted 90 days after `last_event_at`.
- Purging a task from the trash deletes its items through the foreign key.

A daemon job in `src/cli.ts` does the pruning, next to `purgeTrash` and
`pruneSessions`, under a new advisory lock key
(`LOCK_KEYS.notificationPrune = 7404` in `src/service/locks.ts`).

Notifications are not part of export and import (`RECORD_TYPES` in
`src/service/transfer.ts` stays as it is). They are transient and tied to
people, and import already reassigns everything to the importer.

Rejected: keeping items forever (an unbounded table for data nobody reads
twice), and deleting on read (people want to find "the thing I saw this
morning" again).

### Migration sketch

The next free number is 0042 at the time of writing. Another branch may take
it first; use whatever is next. Expand-only and idempotent, as `AGENTS.md`
requires.

```sql
-- Inbox notifications: one row per recipient and event group.
-- Expand-only: older code ignores the table.

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL
    DEFAULT '00000000-0000-4000-8000-000000000001'
    REFERENCES workspaces(id),
  recipient_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL,
  entity_id uuid NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source_entity_id uuid REFERENCES entities(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_token_id uuid REFERENCES tokens(id) ON DELETE SET NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  event_count integer NOT NULL DEFAULT 1,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_event_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS notifications_unread_unique
  ON notifications (recipient_user_id, entity_id, type)
  WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_recipient_recent_idx
  ON notifications (recipient_user_id, last_event_at DESC);

CREATE INDEX IF NOT EXISTS notifications_entity_idx
  ON notifications (entity_id);
```

The emit statement, in outline:

```sql
INSERT INTO notifications
  (workspace_id, recipient_user_id, type, entity_id, source_entity_id,
   actor_user_id, actor_token_id, payload)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (recipient_user_id, entity_id, type) WHERE read_at IS NULL
DO UPDATE SET
  event_count = notifications.event_count + 1,
  last_event_at = now(),
  source_entity_id = EXCLUDED.source_entity_id,
  actor_user_id = EXCLUDED.actor_user_id,
  actor_token_id = EXCLUDED.actor_token_id,
  payload = notifications.payload || EXCLUDED.payload
    || jsonb_strip_nulls(jsonb_build_object('from', notifications.payload->'from'))
WHERE notifications.source_entity_id IS DISTINCT FROM EXCLUDED.source_entity_id
   OR EXCLUDED.source_entity_id IS NULL;
```

No backfill. The Inbox starts empty on upgrade; inventing items for past
events would bury the first real ones.

## Who is "someone else"

One rule decides events 1 and 2:

> A person is notified when the acting person of the write, `scope.userId`,
> is not that person.

What follows from it:

| Who made the write | Notifies me? | Why |
|---|---|---|
| Another member, in the browser | Yes | Shown as "Ben". |
| Another member's agent (a token owned by Ben) | Yes | `scope.userId` is Ben. Shown as "Ben (agent)". Ben is accountable for what his agent does. |
| Me, in the browser | No | |
| My own agent (a token owned by me) | No for events 1 and 2 | The agent acts as me. I started the session and read its output. If it notified me, every working session would fill my own Inbox, and the items that matter would drown. |
| My own agent, asking for a decision | Yes | Event 3 exists for exactly this. It is explicit, so it is never noise. |
| The system actor | No | `insertNextOccurrence()` creates the next occurrence of a recurring task with `actorKind: "system"` and copies the assignee. Nobody did anything, and the assignee does not change. |
| A request without a person | No | `scope.userId` is null on an instance without accounts and in background jobs. There is nobody to notify and nobody to compare with. |

A connection from the daemon's own machine without a token acts as the owner
(`ownerMember()` in `src/rest/server.ts`), so it counts as the owner in
person.

Rejected: notifying me about my own agent's changes (the volume problem
above), and treating another member's agent differently from that member
(there is no reason for a person to care which of Ben's tools made the
change; the label still says "(agent)").

## Which writes produce which notification

"Emit" below means the upsert from the data model section, with the
recipient, type and task given. All conditions are checked against values the
function already has in hand.

### Event 1: `assigned`

Recipient: the new assignee.

| Write | Condition |
|---|---|
| `write()` in `src/service/entities.ts`, `input.kind === "task"` | The resolved `assigneeUserId` is not null and differs from `scope.userId`. This is a task created for someone else. |
| `update()` in `src/service/entities.ts`, the `fields.assignee !== undefined` branch | The resolved assignee is not null, differs from `prior[0].assigneeUserId`, and differs from `scope.userId`. |

Writes that change an assignee and do not notify:

- `update()` when a task moves where its assignee cannot follow: the task
  goes to the mover (`set.assigneeUserId = scope.userId`). The new assignee
  is the actor.
- `updateProject()` in `src/service/projects.ts` when a project turns
  private: its tasks go to the owner, and only the owner can make that
  change. The new assignee is the actor.
- `removeMember()` in `src/service/members.ts`: tasks become unassigned.
  There is no recipient.
- `insertNextOccurrence()` in `src/service/recurrence.ts`: system actor,
  same assignee.
- `importWorkspace()` in `src/service/transfer.ts`: a restore, not an event.

The person a task was taken away from is not notified in v1.

### Event 2: `status_changed` and `worklog_added`

"A task of mine" means I am its assignee, the same meaning as the "My tasks"
filter. Recipient: the task's assignee, when it is not null and differs from
`scope.userId`.

| Write | Type | Condition |
|---|---|---|
| `update()` in `src/service/entities.ts` | `status_changed` | `prior[0].kind === "task"` and `normalizedFields.status` is set and differs from `prior[0].status`. The assignee is the one after the update. |
| `skipOccurrence()` in `src/service/recurrence.ts` | `status_changed` | Always: it sets the status to `rejected`. `from` is the task's status before. |
| `addWorklogEntry()` in `src/service/entities.ts` | `worklog_added` | `parent.kind === "task"`. `source_entity_id` is the new entry. |

Rules that keep this quiet:

- One `update()` call that both assigns a task to me and changes its status
  emits `assigned` only. I see the current status when I open it.
- Only tasks. `addWorklogEntry()` is also used for notes, and for objectives
  and key results through `logChange()` in `src/service/okr.ts`. Those have
  no assignee and emit nothing.
- `setSessionSnapshot()` in `src/service/session_snapshot.ts` emits nothing.
  It is mechanical capture in `metadata`, not a worklog entry.
- `update_entities` (the MCP batch tool) calls `update()` once per item, so
  it needs no handling of its own.
- Edits to title, body, tags, priority, due date, and moving, trashing or
  restoring a task emit nothing in v1.

### Event 3: `decision_requested`

See the next section. Emitted by `addWorklogEntry()` when the entry carries
`needsDecision`.

### Coalescing

There is at most one unread item per recipient, task and type.

- Ten worklog entries in an hour on one task give one unread item: "Ben
  (agent) added 10 worklog entries", showing the latest excerpt and the
  latest time. `event_count` is 10.
- Once I mark it read, the next entry starts a new item. That is the signal I
  want: something happened since I last looked.
- For `status_changed`, the row keeps the first `from` and takes the newest
  `to`: open, then in progress, then done reads "open → done". If the status
  returns to where it started (`from` equals `to`), the unread row is deleted.
  Nothing changed that I need to know.
- For `assigned`, a second assignment to the same person while unread can
  only follow an unassignment; the row is refreshed.
- For `decision_requested`, a newer question on the same task replaces the
  unanswered one. `event_count` stays 1. The earlier question remains in the
  task's worklog.
- Different types on one task stay separate rows. The page groups them
  visually under the task (see Web UI).

Rejected: a time window ("merge events less than an hour apart"). It needs a
clock rule that is hard to explain, and an unread task still collects 24
items a day. "Until read" is one sentence and bounds the Inbox by the number
of tasks, not the number of events.

## Event 3: how an agent asks for a decision

### The four options

| Option | Definition cost | Verdict |
|---|---|---|
| A new MCP tool, `request_decision(id, question, options?)` | About 900 to 1,100 characters, on every session of every agent, used in a small share of them. | Rejected. Clear, but the most expensive, and it splits "what is blocking" between two tools: `add_worklog` already asks the agent to write exactly that. |
| A flag on `add_worklog`: `needsDecision: true` | About 300 characters. | **Chosen.** |
| A convention: a tag such as `needs-decision`, or a new status such as `blocked` | 0 to 150 characters of instructions. | Rejected. A tag is free text that nothing validates and nothing removes when the answer arrives; the question itself has no home. A new status changes every board, filter, count and the stored status vocabulary, which was just fixed. |
| A `blocks` edge from a "decision" task assigned to the person | 0 | Rejected. `blocks` links a task to a task. Each question would become a task with a KEY-SEQ, clutter the lists, and need closing by hand. And when my own agent creates it for me, the actor is me, so event 1 does not fire. |

Why the flag wins:

- The question is the worklog body. The agent already writes "what was done,
  what's next, what's blocking" there when it pauses, so the request rides on
  a call it makes anyway.
- The request and the answer both live in the task's worklog, where the next
  session and other people already look. No second place to read.
- It is one boolean. An agent that never needs it pays about 300 characters.

### The contract

`CreateWorklogEntryInput` in `src/service/types.ts` gains
`needsDecision: z.boolean().default(false)`. `addWorklogEntry()`:

- refuses it with 400 unless the parent is a task;
- stores `metadata.needsDecision = true` on the worklog entry, so the drawer
  can mark the entry;
- emits `decision_requested` with `source_entity_id` set to the entry.

The recipient is the person the agent acts for, `scope.userId`. An agent
needs the decision from the person who runs it: that person started the
session, knows what it was asked to do, and is the one whose next session
will carry on. If the task is assigned to someone else, that person receives
the ordinary `worklog_added` item, because someone else's agent wrote on
their task.

Rejected: sending the request to the task's assignee. My agent working on
Ben's task would then interrupt Ben with a question about a session he never
saw.

When the request has no person (an instance without accounts), nothing is
emitted, and the tool result says so: "no member to notify; ask the user in
this session".

The MCP tool `add_worklog` in `packages/cli/src/mcp/server.ts` gains the
parameter and one sentence in its description. Proposed text:

- Description, appended: "Set `needsDecision` when you cannot continue
  without the user's choice: they are notified, and their answer appears in
  the next opening brief."
- Parameter: `needsDecision: z.boolean().optional().describe("True when
  blocked on the user's decision. Put the question and the options in
  body.")`.

Tool result when the flag is set: `added worklog entry 1a2b3c4d on BOT-12;
decision requested from Ann. Do not continue this part until it is answered.`

### What the person sees

The item sits at the top of the Inbox in its own group, "Needs your
decision", above everything else and regardless of age:

```
 NEEDS YOUR DECISION
 ┌──────────────────────────────────────────────────────────────────┐
 │ ● Claude Code @ MacBook is waiting on BOT-212                    │
 │   Add device authorization to the CLI                    2h ago  │
 │   "Two options for the token store: (a) keychain, needs a        │
 │   native module; (b) a 0600 file like today. Which one?"         │
 │   ┌──────────────────────────────────────────────┐               │
 │   │ Answer…                                      │  [Answer]     │
 │   └──────────────────────────────────────────────┘  Dismiss      │
 └──────────────────────────────────────────────────────────────────┘
```

Clicking the title opens the task drawer, where the worklog entry carries a
"Needs decision" marker and the existing `WorklogComposer` in
`web/src/components/EntityDrawer.tsx` is the place to answer.

### How the person answers

By writing a worklog entry on the task. There is no separate answer route.
The answer box in the Inbox and the composer in the drawer both call the
existing `POST /v1/entities/:id/worklog`.

`addWorklogEntry()` closes an open request as a side effect. When a worklog
entry is written on a task by a person who has an unread `decision_requested`
item on that task:

- written without a token (the person, in the browser): it is the answer.
  The item gets `read_at = now()` and `payload.answerId` set to the entry.
- written with a token and without `needsDecision` (the person's agent moved
  on, usually because the person answered in the session): the item gets
  `read_at = now()` and no answer.

Changing the task to `done` or `rejected` in `update()` closes the request
the same way, without an answer.

"Dismiss" in the Inbox is plain mark-read. So for this type, unread means
waiting, and no extra state column is needed:

| `read_at` | `payload.answerId` | State |
|---|---|---|
| null | absent | Waiting |
| set | set | Answered |
| set | absent | Dismissed, or overtaken by later work |

"Mark all read" leaves waiting decisions alone, so a sweep of the Inbox never
silently drops a question. They are marked read only one by one.

### How the answer reaches the agent's next session

Through the opening brief. No tool call, and no cost when there is nothing to
report.

`openingBrief()` loads the caller's `decision_requested` items for tasks in
the brief's scope (the project, or outside every project for the workspace
brief), and `formatOpeningBrief()` prints them as the first section after the
header, before "In Progress", so the hook's 9000-character cut never removes
them:

```
## Decisions (2)
- [BOT-212] ANSWERED by Ann 2025-06-03 09:14: "Use the 0600 file. Keychain can wait." (asked: "Two options for the token store: (a) keychain…")
- [BOT-215] WAITING since 2025-06-02 17:40: "Ship with the flag on or off by default?" Do not decide this yourself; work on something else or ask the user.
```

Rules:

- Waiting items are shown as long as they are unread and the task is open or
  in progress.
- Answered and dismissed items are shown until the person's agent writes a
  later worklog entry on that task (the answer was picked up), or the task is
  closed, or seven days pass. This is derived on each read; the brief stays
  read-only and idempotent.
- A dismissed item reads "DISMISSED without an answer; ask the user if it
  still matters".
- At most five items, waiting first, each excerpt cut at 200 characters. The
  section costs nothing when empty and at most about 1,500 characters.
- The workspace brief adds one line when other projects have waiting
  decisions: "Decisions waiting in: BOT (2), WEB (1)".

The answer is also an ordinary worklog entry, so `list_worklog` shows it and
the "last log" line under an in-progress task shows it too. The section
exists because those two paths fail when the task is not in progress, falls
outside the ten tasks the brief lists, or has a newer entry.

## Visibility

The rule from `AGENTS.md` holds without exception: an item must never reveal
an entity the recipient cannot see.

Two mechanisms make that true by construction:

1. **A row holds no content.** No title, no excerpt, no project key. Only
   ids, a type, a count, and for `status_changed` two status words. A leaked
   row would say "something happened to a task you cannot open", and the
   second mechanism prevents even that.
2. **Every read joins the entity through the scope predicate.** The list and
   the count both run
   `JOIN entities e ON e.id = n.entity_id` with `entityInScope` applied to
   the alias `e` and `e.deleted_at IS NULL`, next to
   `n.recipient_user_id = scope.userId` and the workspace filter. An item
   whose task the recipient can no longer see is not returned and not
   counted. The excerpt comes from a second join on `source_entity_id` under
   the same predicate.

Rejected: storing a snapshot of the title and excerpt in the row. It makes
the list query one join cheaper and guarantees a leak the first time a
project turns private, a task moves, or a title is edited to remove
something.

The recipient filter is also a hard rule: there is no way to read another
person's Inbox, for any role. Owners and admins govern the instance, not
content.

What happens on changes:

| Change | Effect on items |
|---|---|
| A project turns private (`updateProject()`) | Other members' items for tasks in it disappear at once through the read-time join. `updateProject()` also deletes them in the same place where it reassigns the tasks, so they do not come back if the project is shared again later. |
| A member is removed (`removeMember()`) | Their account is disabled, not deleted, so the foreign key cascade does not fire. `removeMember()` deletes the rows where they are the recipient, in its transaction. Items they caused for other people stay; their name still resolves through `userNames()`. |
| A task moves out of a shared project, or into a private one (`update()`) | Hidden by the read-time join. Not deleted; pruned by retention. If the task moves back, the item reappears, which is correct. |
| A task is trashed (`remove()`) | Hidden while `deleted_at` is set. Restoring brings the items back. Purging deletes them through the foreign key. |
| A task is reassigned away from me | Existing items stay; the task is still visible to me in a shared project. |
| A token is revoked | `actor_token_id` becomes null. The item then reads as the person, without "(agent)". |

The count uses the same query as the list, so the badge never shows a number
the page cannot explain.

Both new read routes go into the sweep in `tests/members.test.ts`, and a
dedicated test covers the private-project and removed-member cases.

A token's name appears in an item only where entities already expose it
(`actor.token` on every serialized entity in a shared project), so this adds
no new exposure.

## REST routes

Three routes in `src/rest/routes.ts`, thin wrappers over a new
`src/service/notifications.ts`.

| Route | Purpose |
|---|---|
| `GET /v1/notifications?unread=true&limit=50&before=<last_event_at>` | The caller's items, newest first. `unread=true` filters; `before` pages. |
| `GET /v1/notifications/count` | `{ "unread": 7, "decisions": 1 }`. Polled by the navigation. |
| `POST /v1/notifications/read` | Mark read. Body: `{ "ids": [...] }`, or `{ "entityId": "..." }` for everything about one task, or `{ "all": true }`. `entityId` and `all` skip waiting decisions. Returns `{ "updated": n }`. Idempotent. |

One list item, as returned:

```json
{
  "id": "…",
  "type": "worklog_added",
  "read": false,
  "eventCount": 10,
  "createdAt": "…",
  "lastEventAt": "…",
  "payload": {},
  "actor": { "name": "Ben", "agent": true, "token": "Claude Code @ MacBook" },
  "entity": { "id": "…", "ref": "BOT-212", "title": "Add device authorization to the CLI", "status": "in_progress", "projectId": "…" },
  "excerpt": "Two options for the token store: (a) keychain…"
}
```

`entity` reuses `toEntityRef()` from `src/service/blockers.ts`. `excerpt` is
the first 240 characters of the source worklog entry, whitespace collapsed.

A request without a person (`scope.userId` null) gets an empty list, a zero
count, and `updated: 0`. No error, so an instance without accounts behaves
the same as one with nothing to show.

Decisions not taken:

- No "mark unread". It is a small addition later (`"read": false` in the
  body) if anyone asks.
- No delete route. Retention removes items.
- No create route. Notifications only come from writes.
- No answer route. The answer is a worklog entry.

## MCP surface

### Recommendation: no new tool

| Change | Definition cost | Output cost |
|---|---|---|
| `needsDecision` on `add_worklog` | About +300 characters: 42,175 → about 42,475, +0.7%. `add_worklog` goes from 1,233 to about 1,530. | About +80 characters in the result, only when the flag is used. |
| "Decisions" section in the opening brief | 0 | 0 when empty; at most about 1,500 characters. |
| One Inbox line in the opening brief | 0 | 0 when nothing is unread; otherwise under 80 characters. |

The 300 is an estimate from the proposed wording. The implementing task must
measure the real number the same way the baseline was measured and report it.

The Inbox line, printed under the "Acting as" line when the person has unread
items of the other three types:

```
_Inbox: 3 unread for Ann (assigned 1, changed 2). They read it in the web UI._
```

It lets an agent mention it ("you have three unread items") without being
able to read them, which matters while there is no email or push.

### Rejected: `list_notifications` and `mark_notifications_read` tools

About 900 characters each, in every session. An agent has little use for
them: a task assigned to its person already appears under "Open Tasks" in the
brief (the brief selects `assignee = me`), and the latest worklog entry
already appears under an in-progress task. The agent would spend context to
read a second copy of what it has. Read state is a person's, and an agent
marking items read would hide them from the person they are for.

If a later version wants agents to triage the Inbox, add one read-only tool
then, and measure it.

### Rejected: putting unread items of all types into the brief

Types 1 and 2 are for the person. Listing them would cost up to a few hundred
characters per session for information the brief already carries in another
form.

### Annotations

`add_worklog` keeps its annotations (`readOnlyHint: false`,
`destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`).
The `opening_brief` tool and resource stay read-only.

## Web UI

### Navigation

"Inbox" is the first item in the sidebar's top group, above "Today", in
`web/src/components/ProjectsSidebar.tsx`. It shows the unread count as a
filled pill on the right, using the same slot the Trash count uses
(`NavItem` children). No pill at zero. Counts above 99 show "99+". When a
decision is waiting, the pill takes the warning colour.

```
 ┌───────────────────────┐
 │ botnote               │
 │                       │
 │ ▣ Inbox          (7)  │
 │ ☀ Today               │
 │ ▦ Tasks               │
 │ ≡ Backlog             │
 │ ◎ OKR                 │
 │ ▤ Overview            │
 │                       │
 │ Projects        ⇅  +  │
```

The count comes from a `useNotificationCount()` hook in
`web/src/api/hooks.ts` with `refetchInterval: POLL_INTERVAL` (30 seconds, the
interval every other list uses). Marking read updates the cached count at
once and then invalidates it.

The item is hidden when the instance has no accounts (`whoami` returns no
user), because nothing can arrive there.

The route is `/inbox`. The redirect from `/inbox` to `/backlog`, added when
the old page was renamed, is removed in the same change.

### Page layout, desktop (1440 wide)

A single column, `max-w-3xl`, like the Backlog and Trash pages.

```
 ▣ Inbox   7 unread                         [ Unread | All ]   Mark all read

 NEEDS YOUR DECISION
 ┌──────────────────────────────────────────────────────────────────┐
 │ ● Claude Code @ MacBook is waiting on BOT-212            2h ago  │
 │   Add device authorization to the CLI                            │
 │   "Two options for the token store: (a) keychain… Which one?"    │
 │   [ Answer…                                    ] [Answer] Dismiss│
 └──────────────────────────────────────────────────────────────────┘

 TODAY
 ┌──────────────────────────────────────────────────────────────────┐
 │ ● (B) Ben assigned you  HOME-41  Book the plumber        09:12 ✓ │
 │──────────────────────────────────────────────────────────────────│
 │ ● (B) Ben (agent) added 10 worklog entries  BOT-198      08:40 ✓ │
 │       Rename Inbox to Backlog                                    │
 │       "Routes moved; redirect from /inbox in place. Next: …"     │
 │──────────────────────────────────────────────────────────────────│
 │   (B) Ben changed status  open → done  HOME-39           08:02   │
 │       Pay the electricity bill                                   │
 └──────────────────────────────────────────────────────────────────┘

 YESTERDAY
 ┌──────────────────────────────────────────────────────────────────┐
 │   (C) Cy assigned you  WEB-7  Review the landing copy    17:55   │
 └──────────────────────────────────────────────────────────────────┘
```

- **Grouping.** "Needs your decision" first, holding every waiting decision.
  Then by day of `last_event_at` in the workspace timezone: Today, Yesterday,
  the weekday name for the last week, then the date.
- **Row.** An unread dot, the actor's avatar (`MemberAvatar` from
  `web/src/components/tasks/Assignee.tsx`), one sentence built from type,
  actor and payload, the task reference in the project's colour, the title,
  an excerpt for worklog items, the time. When several types are unread for
  one task on the same day, the rows are adjacent and the title is shown
  once.
- **Read and unread.** Unread rows have the dot and normal weight. Read rows
  have no dot and subtle text. The default tab is "Unread"; "All" shows both,
  paged with "Load more".
- **Click-through.** Clicking a row opens the entity drawer
  (`useDrawer().open(entity.id)`) over the page and marks that row read. The
  list stays in place behind the drawer. For worklog items the drawer scrolls
  to the source entry.
- **Mark read.** A check button at the right of each unread row, visible on
  hover on desktop. "Mark all read" in the header calls the route with
  `all: true` and shows an undo-free toast with the count: "6 marked read. 1
  decision is still waiting."
- **Opening a task anywhere marks it read.** `EntityDrawer` calls the route
  with `entityId` when it opens a task, so an item does not stay unread after
  the person has plainly seen the task from the board. Waiting decisions are
  excluded.
- **Keyboard.** None in v1 beyond what the drawer has.

### Empty states

- "Unread" tab with nothing unread: "You're all caught up." and a line under
  it: "Assignments, changes to your tasks and questions from your agents
  arrive here." With a link "Show all" when read items exist.
- "All" tab with nothing at all: the same explanation without the link.
- Alone on the instance (one member): the explanation names only what can
  happen: "Questions from your agents arrive here."

### Mobile (390 wide)

The sidebar is off-canvas on mobile, so its pill is out of sight. The
navigation button in `web/src/components/TopBar.tsx` (the `isMobile` branch)
gets a small dot when the unread count is above zero.

```
 ┌──────────────────────────────────────┐
 │ ☰•  botnote                 🔍  (A)  │
 ├──────────────────────────────────────┤
 │ Inbox  7 unread                      │
 │ [ Unread | All ]       Mark all read │
 │                                      │
 │ NEEDS YOUR DECISION                  │
 │ ┌──────────────────────────────────┐ │
 │ │ ● Claude Code @ MacBook          │ │
 │ │   is waiting on BOT-212    2h ✓  │ │
 │ │   Add device authorization…      │ │
 │ │   "Two options for the token     │ │
 │ │   store: (a) keychain…"          │ │
 │ │   [ Answer…                    ] │ │
 │ │   [Answer]   Dismiss             │ │
 │ └──────────────────────────────────┘ │
 │ TODAY                                │
 │ ┌──────────────────────────────────┐ │
 │ │ ● (B) Ben assigned you     09:12 │ │
 │ │   HOME-41 Book the plumber    ✓  │ │
 │ │──────────────────────────────────│ │
 │ │ ● (B) Ben (agent) added 10       │ │
 │ │   worklog entries          08:40 │ │
 │ │   BOT-198 Rename Inbox to…    ✓  │ │
 │ └──────────────────────────────────┘ │
 └──────────────────────────────────────┘
```

Rows wrap to two or three lines; titles truncate with an ellipsis; the check
button is always visible because there is no hover. The drawer must be
checked at this width. Long and Chinese titles must be checked in both
layouts, in light and dark.

## Delivery channels out of scope for v1

v1 delivers in two places only: the web Inbox, and the opening brief for
decisions. A person who has neither a browser tab nor an agent session open
learns nothing until they open one. That is accepted for v1.

Not built:

- **Email.** The instance has no SMTP; invites are links sent by hand
  (`docs/multi-user-design.md`).
- **Web push and browser notifications.**
- **Chat webhooks** (Slack, Telegram and the like).
- **A tab title count** such as "(3) botnote". Cheap, and a reasonable
  follow-up, but not part of the first version.

What a later version needs, none of which the v1 schema blocks:

- SMTP settings per instance, with a test button, and a verified address per
  person.
- Per-person preferences: which types go to which channel, and a digest
  interval. A `notification_settings` table keyed by user.
- Delivery state per channel, so a retry never sends twice: either a
  `notification_deliveries` table `(notification_id, channel, sent_at,
  error)` or a `delivered_at` column per channel.
- An outbox worker in `src/cli.ts` under its own advisory lock, like the
  existing jobs. It must send after a delay, so that coalescing and "read
  within a minute in the browser" cancel the message.
- For email: unsubscribe links, a digest format, and a decision on whether
  mail may contain task titles at all, since mail leaves the instance.
- For web push: a service worker, a web app manifest, VAPID keys, and a
  `push_subscriptions` table per browser.

## Risks

- **Write path coupling.** Every task write now does one more statement.
  It is a single indexed upsert in the same transaction; a failure fails the
  write, which is the right outcome for a foreign key or constraint bug and
  keeps the two in step. The search latency target is unaffected.
- **Wrapping `write()` in a transaction** changes a hot path that has none
  today. The sequence trigger and the idempotency lookup stay as they are;
  the test suite covers them.
- **Polling.** One count query per open tab every 30 seconds. It is an index
  scan on the partial index joined to the visible entities; with at most a
  few hundred unread rows per person this is far below the cost of the task
  lists that already poll at the same rate.
- **Agents overusing `needsDecision`.** Coalescing bounds it to one waiting
  item per task. The description says "cannot continue". If it still becomes
  noise, tighten the wording before adding machinery.
- **Agents ignoring the "Decisions" section.** It is first in the brief and
  phrased as an instruction. Check it in a real session before calling the
  feature done.
- **A decision closed by accident.** Any later worklog entry by the person's
  agent closes a waiting request. If the agent logs unrelated progress on the
  same task, the question leaves the Inbox while still open in substance. It
  remains in the worklog, and the brief shows it as dismissed for seven days.
- **`/inbox` changes meaning.** A bookmark made before the rename showed the
  Backlog; it will show notifications. The redirect existed for a short time
  only.
- **Tests that truncate.** Suites run `TRUNCATE ... entities ... CASCADE`,
  which empties `notifications` through its foreign keys. No test helper
  needs to change.

## Open questions for the owner

Decided on 2026-12-06: every recommendation below is accepted except
question 7. The brief does not tell the agent how many items its person has
unread: the agent can do nothing with the number, and it costs context. The
brief carries the Decisions section only. Question 9 is accepted knowing who
it affects: someone trying botnote on their own machine without ever creating
an account has no Inbox until they create one.

1. **Does a change made by my own agent to my own task notify me?**
   Recommended: no. Only an explicit decision request does. Otherwise my own
   sessions fill my Inbox.
2. **Is "a task of mine" only a task assigned to me, or also one I created
   and gave to someone else?** Recommended: assigned to me only, for v1. It
   matches "My tasks" everywhere else. The obvious follow-up is to tell the
   creator when a task they handed over is closed; the table supports it
   without change, since a recipient is just a column.
3. **Who receives an agent's decision request: the person the agent acts
   for, or the task's assignee?** Recommended: the person the agent acts for.
4. **Does asking for a decision change the task's status?** Recommended: no.
   The task stays in progress; the Inbox item and the brief carry the state.
5. **May "Mark all read" dismiss waiting decisions?** Recommended: no. They
   are dismissed one at a time.
6. **Does opening a task from a board mark its items read?** Recommended:
   yes, except waiting decisions.
7. **Should the brief tell the agent how many items its person has unread?**
   Recommended: yes, one line under 80 characters, only when above zero.
8. **Retention: 30 days after reading, 90 days unread?** Recommended: yes,
   as constants; make them environment variables only if someone asks.
9. **An instance without accounts gets no Inbox.** Recommended: accept. The
   recipient is a person, and there is none. The owner's instance has
   accounts.
10. **Nobody is notified about an unassigned task in a shared project.**
    Recommended: accept for v1. Watching a project is a separate feature.
11. **Not notified in v1: a task taken away from me, trashed, re-dated,
    re-prioritised or edited by someone else.** Recommended: accept. Add
    types later one at a time, after seeing how much the three produce.
12. **The `botnote` CLI uses a token, so its writes count as an agent's.**
    Recommended: accept. It only affects the "(agent)" label.

## Task breakdown

Eight tasks in dependency order. Each fits one focused session. Tasks 1 to 4
are the backend, 5 to 6 the agent side, 7 to 8 the web UI. After task 4 the
feature works end to end through REST; 5 and 7 can then run in parallel.

### 1. Add the notifications table and the service that reads and marks it

Create the table and `src/service/notifications.ts` with `emit` (the
coalescing upsert, taking a transaction executor), `list`, `count`,
`markRead` and `pruneExpired`. No caller emits yet.

Files: `src/db/migrations/00NN_notifications.sql`, `src/db/schema.ts`,
`src/service/notifications.ts`, `src/service/index.ts`,
`src/service/locks.ts`, `src/cli.ts`, `tests/notifications.test.ts`.

Acceptance:

- The migration is idempotent: running it twice succeeds.
- `emit` twice for the same recipient, task and type leaves one unread row
  with `event_count` 2; after `markRead`, a third `emit` creates a second
  row.
- `emit` twice with the same `source_entity_id` leaves `event_count` at 1.
- A `status_changed` that returns to its first `from` deletes the unread row.
- `list` and `count` return nothing for a task the caller cannot see: a
  private project of another member, a loose task of another author, a
  trashed task. They apply `entityInScope`.
- `list` and `count` for another recipient's rows return nothing.
- `markRead` with `all` or `entityId` leaves an unread `decision_requested`
  row unread; with `ids` it marks it.
- A scope without `userId` gets an empty list, zero and zero.
- `pruneExpired` deletes read rows older than 30 days and unread rows older
  than 90, and runs in the daemon under `LOCK_KEYS.notificationPrune`.

### 2. Expose the Inbox over REST

Add the three routes and put the two read routes in the visibility sweep.

Files: `src/rest/routes.ts`, `tests/members.test.ts`,
`tests/notifications.test.ts`.

Acceptance:

- `GET /v1/notifications`, `GET /v1/notifications/count` and
  `POST /v1/notifications/read` behave as specified in "REST routes",
  including `unread`, `limit`, `before`, and the three body forms.
- Items carry `actor`, `entity` (with KEY-SEQ `ref`), `excerpt` and `payload`.
- Both GET routes are in `READS` in `tests/members.test.ts` and the sweep
  passes with notifications seeded for each person about private content.
- The routes appear in the OpenAPI output with a `notifications` tag.

### 3. Notify the assignee when someone else assigns a task or changes it

Emit `assigned`, `status_changed` and `worklog_added` from the service
functions named in "Which writes produce which notification".

Files: `src/service/entities.ts` (`write`, `update`, `addWorklogEntry`),
`src/service/recurrence.ts` (`skipOccurrence`),
`tests/notifications.test.ts`.

Acceptance, each as a test with two members and tokens for both:

- Ben creates a task assigned to Ann: Ann has one `assigned` item, Ben none.
- Ben reassigns an existing task to Ann: one `assigned` item. Reassigning to
  the same person again: no second item.
- Ben changes the status of Ann's task: one `status_changed` item with
  `from` and `to`. A PATCH with the unchanged status: nothing.
- Ben assigns and changes status in one call: `assigned` only.
- Ben adds ten worklog entries to Ann's task: one item, `event_count` 10,
  the excerpt of the tenth.
- The same writes made by Ann in the browser, and by Ann's token: no item
  for Ann.
- The same writes made with Ben's token: an item whose actor is Ben, marked
  as agent.
- The recurrence materializer creating the next occurrence of Ann's task:
  no item.
- A repeated `POST /v1/tasks` with the same `idempotencyKey`: one item.
- A worklog entry on a note or an objective: no item.
- Skipping an occurrence of Ann's recurring task as Ben: one
  `status_changed` item.
- The notification is absent when the write fails (same transaction).

### 4. Remove a person's notifications when they lose access

Keep the table clean where the read-time filter already hides items.

Files: `src/service/projects.ts` (`updateProject`), `src/service/members.ts`
(`removeMember`), `tests/notifications.test.ts`.

Acceptance:

- A shared project with items for Ben turns private: Ben's list and count
  drop them at once, and the rows are gone. Sharing it again does not bring
  them back.
- Removing Ben deletes the rows where he is the recipient and keeps the rows
  he caused for Ann, which still show his name.
- Moving a task to a place Ben cannot see hides his item; moving it back
  shows it again.
- Trashing a task hides its items, restoring shows them, purging deletes
  them.

### 5. Let an agent ask for a decision through add_worklog

Add `needsDecision` end to end and the rules that close a request.

Files: `src/service/types.ts` (`CreateWorklogEntryInput`),
`src/service/entities.ts` (`addWorklogEntry`, `update`),
`packages/cli/src/mcp/http-client.ts`, `packages/cli/src/mcp/server.ts`
(`add_worklog`), `tests/notifications.test.ts`, `tests/mcp.test.ts`.

Acceptance:

- `add_worklog` with `needsDecision: true` through Ann's token creates one
  unread `decision_requested` item for Ann, pointing at the entry, and the
  entry has `metadata.needsDecision`.
- On a note it is refused with 400.
- A second request on the same task replaces the first; still one item.
- Ann writing a worklog entry in the browser marks the item read with
  `payload.answerId` set to that entry.
- Ann's token writing a later entry without the flag marks it read with no
  answer. Closing the task does the same.
- Ben writing on the task does not close Ann's request.
- With Ben as the task's assignee, Ben gets a `worklog_added` item and Ann
  the `decision_requested` one.
- On an instance without accounts the entry is written, nothing is emitted,
  and the tool result says there is nobody to notify.
- The report states the measured size of the `tools/list` output before and
  after, in characters. The target is at most +350.

### 6. Show decisions and the unread count in the opening brief

Files: `src/service/opening_brief.ts` (`openingBrief`,
`formatOpeningBrief`, the `OpeningBrief` type), `src/service/notifications.ts`
(a `decisionsFor` query), `tests/notifications.test.ts`,
`tests/service.test.ts` or wherever the brief is tested today.

Acceptance:

- A project brief for Ann's token lists her waiting decision on a task of
  that project as the first section, and no decision of another project or
  another person.
- After Ann answers, the next brief shows "ANSWERED by Ann" with the answer's
  excerpt. After Ann's token writes a later entry on the task, the line is
  gone. After seven days it is gone.
- A dismissed request shows as dismissed.
- The workspace brief names the projects with waiting decisions.
- The Inbox line appears only when the person has unread items of the other
  types, and stays under 80 characters.
- A brief with no decisions and nothing unread is byte-for-byte the same as
  before, apart from timestamps.
- The section is cut to five items and 200 characters per excerpt; the report
  states the largest size it can reach.
- `POST /v1/opening-brief` stays in the visibility sweep and passes.

### 7. Build the Inbox page and the unread badge

Files: `web/src/pages/InboxPage.tsx` (new content; the Backlog page lives
elsewhere after the rename), `web/src/App.tsx`,
`web/src/components/ProjectsSidebar.tsx`, `web/src/components/TopBar.tsx`,
`web/src/api/client.ts`, `web/src/api/hooks.ts`, `web/src/api/types.ts`,
a unit test under `web/src` for the grouping and the row sentence.

Acceptance:

- `/inbox` shows the page; the old redirect to `/backlog` is gone; nothing
  else in the UI is called Inbox.
- The sidebar shows "Inbox" first with the unread count, no pill at zero,
  "99+" above 99. The count refreshes every 30 seconds and at once after
  marking read.
- On mobile the navigation button shows a dot when something is unread.
- Rows are grouped by day, with unread and read styling, the "Unread" and
  "All" tabs, "Load more", per-row mark read, and "Mark all read".
- Clicking a row opens the entity drawer and marks the row read.
- Both empty states render.
- The nav item is hidden on an instance without accounts.
- Screenshots at 1440x900 and 390x844, light and dark, with seeded data that
  includes long and Chinese titles, a coalesced worklog item, and read rows.
- `pnpm --dir web build` passes.

### 8. Let a person answer a decision from the Inbox and the drawer

Files: `web/src/pages/InboxPage.tsx`,
`web/src/components/EntityDrawer.tsx` (`WorklogEntry`, `WorklogComposer`,
and the mark-read call on open), `web/src/api/hooks.ts`.

Acceptance:

- Waiting decisions appear in "Needs your decision" above all other groups,
  with the question, an answer box and "Dismiss".
- Answering posts a worklog entry on the task, the item leaves the group,
  and the count drops.
- "Mark all read" leaves waiting decisions in place and says so.
- In the drawer, a worklog entry with `metadata.needsDecision` shows a
  "Needs decision" marker while it is waiting, and answering through the
  composer closes it.
- Opening a task's drawer from any page marks that task's other items read.
- The sidebar pill takes the warning colour while a decision is waiting.
- Screenshots as in task 7, with one waiting and one answered decision.
- End to end, run by hand and described in the report: an agent session asks
  with `needsDecision`, the person answers in the web UI, and a new session's
  opening brief shows the answer.
