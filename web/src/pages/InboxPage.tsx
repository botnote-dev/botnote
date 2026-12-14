import { Button } from "@cloudflare/kumo/components/button";
import { InputArea } from "@cloudflare/kumo/components/input";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { cn } from "@cloudflare/kumo/utils";
import {
  ChatCircleDotsIcon,
  CheckIcon,
  NotePencilIcon,
  QuestionIcon,
  ShuffleIcon,
  TrayArrowDownIcon,
  UserPlusIcon,
  type Icon
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import {
  useAddWorklogEntry,
  useMarkNotificationsRead,
  useNotificationCount,
  useNotifications
} from "../api/hooks";
import type { NotificationItem, NotificationType } from "../api/types";
import { Timestamp } from "../components/Timestamp";
import { useDrawer } from "../hooks/useDrawer";
import { StatusCircle, STATUS_LABEL } from "../components/tasks/icons";
import { describe, groupInbox, sentence } from "../lib/inbox";
import { MOD_KEY } from "../lib/modKey";
import { usePageTitle } from "../lib/pageTitle";

const TYPE_ICON: Record<NotificationType, Icon> = {
  assigned: UserPlusIcon,
  status_changed: ShuffleIcon,
  worklog_added: NotePencilIcon,
  decision_requested: QuestionIcon
};

// The icon carries the kind of event, so a mixed list can be scanned by colour.
const TYPE_TONE: Record<NotificationType, string> = {
  assigned: "bg-kumo-brand-tint text-kumo-link",
  status_changed: "bg-kumo-warning-tint text-kumo-warning",
  worklog_added: "bg-kumo-tint text-kumo-subtle",
  decision_requested: "bg-kumo-warning-tint text-kumo-warning"
};

type Filter = "unread" | "all";
const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: "unread", label: "Unread" },
  { value: "all", label: "All" }
];

export function InboxPage() {
  usePageTitle("Inbox");
  const [filter, setFilter] = useState<Filter>("unread");
  const list = useNotifications(filter === "unread");
  const { data: count } = useNotificationCount();
  const markRead = useMarkNotificationsRead();
  const { open: openDrawer } = useDrawer();

  const items = useMemo(() => list.data?.pages.flat() ?? [], [list.data]);
  const { decisions, days } = useMemo(() => groupInbox(items), [items]);
  const sweepable = (count?.unread ?? 0) - (count?.decisions ?? 0);

  const openItem = (item: NotificationItem) => {
    if (!item.read && item.type !== "decision_requested") markRead.mutate({ ids: [item.id] });
    openDrawer(item.entity.id);
  };

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="page-frame max-w-3xl space-y-4">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <TrayArrowDownIcon size={18} className="text-kumo-brand" />
          <h1 className="text-xl font-semibold">Inbox</h1>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Tabs
              variant="segmented"
              size="sm"
              tabs={FILTERS}
              value={filter}
              onValueChange={(v) => setFilter(v as Filter)}
            />
            <Button
              variant="secondary"
              size="sm"
              icon={<CheckIcon size={14} />}
              disabled={sweepable <= 0 || markRead.isPending}
              title={
                decisions.length > 0
                  ? "Decisions stay until you answer or dismiss them"
                  : undefined
              }
              onClick={() => markRead.mutate({ all: true })}
            >
              Mark all read
            </Button>
          </div>
        </header>

        {list.isLoading ? (
          <div className="text-sm text-kumo-subtle">Loading…</div>
        ) : items.length === 0 ? (
          <div className="rounded-md border border-dashed border-kumo-line p-8 text-center">
            <div className="text-sm text-kumo-default">
              {filter === "unread" ? "You're all caught up." : "Nothing here yet."}
            </div>
            <p className="mx-auto mt-1 max-w-sm text-xs text-kumo-subtle">
              {filter === "unread"
                ? "You’ll see updates when someone assigns you a task or changes its status."
                : "Items are kept for 30 days after you read them."}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {decisions.length > 0 && (
              <section aria-label="Needs your decision" className="space-y-2">
                <h2 className="text-xxs font-medium uppercase tracking-wider text-kumo-warning">
                  Needs your decision
                  <span className="ml-1.5 tabular-nums">{decisions.length}</span>
                </h2>
                {decisions.map((item) => (
                  <DecisionCard key={item.id} item={item} onOpen={() => openItem(item)} />
                ))}
              </section>
            )}
            {days.map((day) => (
              <section key={day.label} aria-label={day.label}>
                <h2 className="mb-1.5 text-xxs font-medium uppercase tracking-wider text-kumo-subtle">
                  {day.label}
                </h2>
                <ul className="divide-y divide-kumo-hairline overflow-hidden rounded-md border border-kumo-line bg-kumo-base">
                  {day.items.map((item) => (
                    <InboxRow
                      key={item.id}
                      item={item}
                      onOpen={() => openItem(item)}
                      onMarkRead={() => markRead.mutate({ ids: [item.id] })}
                    />
                  ))}
                </ul>
              </section>
            ))}
            {list.hasNextPage && (
              <div className="text-center">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                >
                  {list.isFetchingNextPage ? "Loading…" : "Load more"}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function TaskLine({ item }: { item: NotificationItem }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="shrink-0 font-mono text-xxs tabular-nums text-kumo-subtle">{item.entity.ref}</span>
      <span
        className={cn(
          "min-w-0 text-sm line-clamp-2 sm:line-clamp-1",
          item.read ? "text-kumo-subtle" : "font-medium text-kumo-default"
        )}
      >
        {item.entity.title || "Untitled task"}
      </span>
    </div>
  );
}

function InboxRow({
  item,
  onOpen,
  onMarkRead
}: {
  item: NotificationItem;
  onOpen: () => void;
  onMarkRead: () => void;
}) {
  const TypeIcon = TYPE_ICON[item.type];
  const { actor, action } = describe(item);
  const statusLabel = (status?: string) => (status && STATUS_LABEL[status]) || status || "";
  return (
    <li className="group relative flex gap-3 px-3 py-3 hover:bg-kumo-tint/50">
      <span
        aria-hidden
        className={cn(
          "mt-2.5 size-1.5 shrink-0 rounded-full",
          item.read ? "bg-transparent" : "bg-kumo-brand"
        )}
      />
      <span
        aria-hidden
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-full",
          TYPE_TONE[item.type],
          item.read && "opacity-60"
        )}
      >
        <TypeIcon size={15} />
      </span>
      <button
        type="button"
        className="min-w-0 flex-1 text-left after:absolute after:inset-0"
        aria-label={`${item.read ? "" : "Unread: "}${sentence(item)}. ${item.entity.ref} ${item.entity.title ?? ""}`}
        onClick={onOpen}
      >
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-1.5 text-sm leading-6",
            item.read ? "text-kumo-subtle" : "text-kumo-default"
          )}
        >
          <span className="font-semibold">{actor}</span>
          {item.type === "status_changed" ? (
            <>
              <span className={cn(!item.read && "font-medium")}>changed the status</span>
              <span className="inline-flex items-center gap-1 rounded-full bg-kumo-tint px-2 text-xs leading-5">
                <StatusCircle status={item.payload.from ?? "open"} size={11} />
                {statusLabel(item.payload.from)}
                <span aria-hidden className="text-kumo-placeholder">→</span>
                <StatusCircle status={item.payload.to ?? "open"} size={11} />
                <b className="font-semibold">{statusLabel(item.payload.to)}</b>
              </span>
            </>
          ) : (
            <span className={cn(!item.read && "font-medium")}>{action}</span>
          )}
        </div>
        <div className="flex min-w-0 items-baseline gap-1.5 text-xs text-kumo-subtle">
          <span className="shrink-0 font-mono text-xxs tabular-nums">{item.entity.ref}</span>
          <span className="min-w-0 line-clamp-2 wrap-anywhere">{item.entity.title || "Untitled task"}</span>
        </div>
        <Timestamp value={item.lastEventAt} className="mt-1 block text-xxs text-kumo-subtle sm:hidden" />
        {item.excerpt && (
          <div className="mt-1 line-clamp-2 text-xs text-kumo-placeholder">{item.excerpt}</div>
        )}
      </button>
      <div className="relative z-10 flex shrink-0 flex-col items-end gap-1 max-sm:empty:hidden">
        <Timestamp value={item.lastEventAt} className="hidden text-xxs tabular-nums text-kumo-subtle sm:block" />
        {!item.read && (
          <button
            type="button"
            className="grid size-8 place-items-center rounded text-xxs text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default sm:h-auto sm:w-auto sm:px-1 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100"
            title="Mark read"
            onClick={onMarkRead}
          >
            <CheckIcon size={16} className="sm:hidden" />
            <span className="sr-only sm:not-sr-only">Mark read</span>
          </button>
        )}
      </div>
    </li>
  );
}

function DecisionCard({ item, onOpen }: { item: NotificationItem; onOpen: () => void }) {
  const [draft, setDraft] = useState("");
  const answer = useAddWorklogEntry();
  const markRead = useMarkNotificationsRead();
  const canAnswer = draft.trim().length > 0 && !answer.isPending;

  async function submit() {
    if (!canAnswer) return;
    try {
      await answer.mutateAsync({
        parentId: item.entity.id,
        input: { body: draft.trim(), actorKind: "human" }
      });
      setDraft("");
    } catch {
      // answer.error renders below
    }
  }

  return (
    <div className="rounded-md border border-kumo-warning/40 bg-kumo-warning-tint/40 p-3">
      <div className="flex items-start gap-2">
        <ChatCircleDotsIcon size={16} className="mt-0.5 shrink-0 text-kumo-warning" />
        <div className="min-w-0 flex-1">
          <button type="button" className="block w-full min-w-0 text-left hover:underline" onClick={onOpen}>
            <TaskLine item={item} />
          </button>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-kumo-subtle">
            <span>Your agent is waiting</span>
            <Timestamp value={item.lastEventAt} className="tabular-nums text-kumo-placeholder" />
          </div>
          {item.excerpt && (
            <p className="mt-2 whitespace-pre-wrap border-l-2 border-kumo-warning/50 pl-2.5 text-sm text-kumo-default">
              {item.excerpt}
            </p>
          )}
          <InputArea
            aria-label={`Answer for ${item.entity.ref}`}
            rows={2}
            className="mt-2.5 block w-full resize-y py-1.5 text-sm leading-snug"
            placeholder="Answer… it is logged on the task and shown to your agent's next session"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <div className="mt-1.5 flex items-center gap-2">
            <Button variant="primary" size="sm" disabled={!canAnswer} onClick={() => void submit()}>
              {answer.isPending ? "Sending…" : "Answer"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={markRead.isPending}
              title="Close the question without answering"
              onClick={() => markRead.mutate({ ids: [item.id] })}
            >
              Dismiss
            </Button>
            <span className="ml-auto hidden text-xxs text-kumo-placeholder sm:inline">
              <kbd>{MOD_KEY}</kbd>+<kbd>Enter</kbd> to answer
            </span>
          </div>
          {answer.error && (
            <div className="mt-1 text-xs text-kumo-danger">{(answer.error as Error).message}</div>
          )}
        </div>
      </div>
    </div>
  );
}
