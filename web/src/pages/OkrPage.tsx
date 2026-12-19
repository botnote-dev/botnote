import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { cn } from "@cloudflare/kumo/utils";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ClockCounterClockwiseIcon,
  DotsThreeIcon,
  FileTextIcon,
  NotebookIcon,
  PencilSimpleIcon,
  PlusIcon,
  TargetIcon,
  XIcon
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { useSearchParams } from "react-router-dom";
import remarkGfm from "remark-gfm";
import { api } from "../api/client";
import {
  useOkr,
  useOkrCurrent,
  useOkrMutation,
  useOkrReviews,
  useProjects,
  useWorklog
} from "../api/hooks";
import {
  OKR_STATUSES,
  type Entity,
  type EntityRef,
  type KeyResult,
  type Objective,
  type OkrStatus,
  type Project,
  type ReviewType
} from "../api/types";
import { DateField } from "../components/DateField";
import { ProjectIcon, ProjectKey } from "../components/ProjectIcon";
import { SelectField } from "../components/SelectField";
import { useDrawer } from "../hooks/useDrawer";
import { useIsMobile } from "../hooks/useIsMobile";
import {
  excerptMarkdown,
  formatMonth,
  formatShortMonth,
  parseRefs,
  scoreBarTone,
  scoreTone,
  shiftQuarter,
  STATUS_LABEL,
  summarizeKeyResults,
  summarizeQuarter,
  TIER_SUGGESTIONS
} from "../lib/okr";
import { usePageTitle } from "../lib/pageTitle";

type OkrTab = "objectives" | "reviews";
type ReviewFilter = "all" | ReviewType;

type Editor =
  | { kind: "objective"; objective?: Objective }
  | { kind: "key-result"; objective: Objective; keyResult?: KeyResult }
  | { kind: "score"; keyResult: KeyResult }
  | { kind: "review"; type: ReviewType; period: string; existing?: Entity }
  | null;

interface ReviewTop5Item {
  title: string;
  refIds?: string[];
}

function reviewTypeOf(review: Entity): ReviewType {
  return review.metadata.type === "monthly" ? "monthly" : "weekly";
}

function reviewPeriodOf(review: Entity): string {
  return String(review.metadata.period ?? "");
}

function reviewTop5Of(review: Entity): ReviewTop5Item[] {
  return Array.isArray(review.metadata.top5) ? (review.metadata.top5 as ReviewTop5Item[]) : [];
}

export function OkrPage() {
  const { data: periods } = useOkrCurrent();
  const [params, setParams] = useSearchParams();
  const quarter = params.get("q") ?? periods?.quarter ?? null;
  const tab: OkrTab = params.get("tab") === "reviews" ? "reviews" : "objectives";
  usePageTitle(
    quarter ? (tab === "reviews" ? `OKR ${quarter} · Reviews` : `OKR ${quarter}`) : "OKR"
  );

  const { data: okr, isLoading } = useOkr(quarter);
  const { data: reviews, isLoading: reviewsLoading } = useOkrReviews(quarter);
  const { data: projects } = useProjects();
  const projectById = useMemo(
    () => new Map((projects ?? []).map((p) => [p.id, p])),
    [projects]
  );

  const [editor, setEditor] = useState<Editor>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [monthFilter, setMonthFilter] = useState<string>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [hideClosed, setHideClosed] = useState<boolean>(false);

  // Reset quarter-scoped filters when changing quarter.
  useEffect(() => {
    setMonthFilter("all");
    setProjectFilter("all");
  }, [quarter]);

  const updateParams = (mutate: (next: URLSearchParams) => void, replace = false) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        mutate(next);
        return next;
      },
      { replace }
    );
  };

  const goQuarter = (delta: number) => {
    if (!quarter) return;
    updateParams((next) => next.set("q", shiftQuarter(quarter, delta)));
  };

  const setTab = (nextTab: OkrTab) => {
    updateParams((next) => {
      if (nextTab === "objectives") next.delete("tab");
      else next.set("tab", nextTab);
    }, true);
  };

  const isCurrent = quarter === periods?.quarter;
  const objectives = okr?.objectives ?? [];
  const allReviews = reviews ?? [];
  const latestWeekly = useMemo(
    () => allReviews.find((r) => reviewTypeOf(r) === "weekly") ?? allReviews[0] ?? null,
    [allReviews]
  );

  const quarterSummary = useMemo(() => summarizeQuarter(objectives), [objectives]);

  const projectsWithObjectives = useMemo(() => {
    const ids = new Set<string>();
    for (const o of objectives) {
      if (o.projectId) ids.add(o.projectId);
    }
    return Array.from(ids)
      .map((id) => projectById.get(id))
      .filter((p): p is Project => Boolean(p))
      .sort((a, b) => a.key.localeCompare(b.key));
  }, [objectives, projectById]);

  const visibleObjectives = useMemo(() => {
    return objectives
      .filter((o) => {
        if (projectFilter !== "all" && o.projectId !== projectFilter) return false;
        if (hideClosed && (o.status === "done" || o.status === "rejected")) return false;
        if (monthFilter !== "all") {
          const matchingKrs = o.keyResults.filter(
            (kr) =>
              kr.month === monthFilter &&
              (!hideClosed || (kr.status !== "done" && kr.status !== "rejected"))
          );
          if (matchingKrs.length === 0) return false;
        }
        return true;
      })
      .map((o) => {
        if (monthFilter === "all" && !hideClosed) return o;
        return {
          ...o,
          keyResults: o.keyResults.filter((kr) => {
            if (monthFilter !== "all" && kr.month !== monthFilter) return false;
            if (hideClosed && (kr.status === "done" || kr.status === "rejected")) return false;
            return true;
          })
        };
      });
  }, [objectives, projectFilter, hideClosed, monthFilter]);

  const hasActiveFilter = monthFilter !== "all" || projectFilter !== "all" || hideClosed;

  return (
    <div className="@container flex h-full flex-col bg-kumo-canvas">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-kumo-line bg-kumo-base px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-2.5">
          <TargetIcon size={18} className="shrink-0 text-kumo-brand" />
          <h1 className="text-xl font-semibold text-kumo-default">OKR</h1>
          <div className="flex items-center gap-0.5 rounded-md border border-kumo-line bg-kumo-canvas px-1 py-0.5">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={<CaretLeftIcon size={13} />}
              aria-label="Previous quarter"
              onClick={() => goQuarter(-1)}
            />
            <span className="px-1.5 font-mono text-xs font-medium tabular-nums text-kumo-default">
              {quarter ?? "…"}
            </span>
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={<CaretRightIcon size={13} />}
              aria-label="Next quarter"
              onClick={() => goQuarter(1)}
            />
          </div>
          {!isCurrent && periods && (
            <button
              className="text-xs font-medium text-kumo-brand hover:underline"
              onClick={() => updateParams((next) => next.delete("q"))}
            >
              Current
            </button>
          )}
        </div>

        <div className="order-last flex w-full items-center justify-between gap-2 @2xl:order-none @2xl:ml-auto @2xl:w-auto">
          <Tabs
            variant="segmented"
            size="sm"
            value={tab}
            onValueChange={(v) => setTab(v as OkrTab)}
            tabs={[
              {
                value: "objectives",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <TargetIcon size={13} />
                    Objectives
                    <span className="tabular-nums text-kumo-subtle">{objectives.length}</span>
                  </span>
                )
              },
              {
                value: "reviews",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <NotebookIcon size={13} />
                    Reviews
                    <span className="tabular-nums text-kumo-subtle">{allReviews.length}</span>
                  </span>
                )
              }
            ]}
          />

          <div className="flex items-center gap-2">
            {tab === "objectives" ? (
              <Button
                size="sm"
                variant="primary"
                icon={<PlusIcon size={14} />}
                onClick={() => setEditor({ kind: "objective" })}
              >
                Objective
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  onClick={() =>
                    periods &&
                    setEditor({ kind: "review", type: "monthly", period: periods.month })
                  }
                >
                  Monthly check
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<PlusIcon size={14} />}
                  onClick={() =>
                    periods &&
                    setEditor({ kind: "review", type: "weekly", period: periods.week })
                  }
                >
                  Weekly review
                </Button>
              </>
            )}
          </div>
        </div>
      </header>

      {tab === "objectives" ? (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
          <div className="page-frame max-w-4xl space-y-4">
            {!isLoading && okr && objectives.length > 0 && (
              <QuarterSummaryBar
                summary={quarterSummary}
                latestWeekly={latestWeekly}
                onOpenReviews={() => setTab("reviews")}
              />
            )}

            {!isLoading && okr && objectives.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="inline-flex items-center gap-0.5 rounded-lg border border-kumo-line bg-kumo-base p-0.5"
                  role="group"
                  aria-label="Filter by month"
                >
                  <FilterPill
                    active={monthFilter === "all"}
                    onClick={() => setMonthFilter("all")}
                  >
                    All months
                  </FilterPill>
                  {okr.months.map((m) => (
                    <FilterPill
                      key={m}
                      active={monthFilter === m}
                      onClick={() => setMonthFilter(m)}
                    >
                      {formatShortMonth(m)}
                      {m === periods?.month && (
                        <span className="ml-1 inline-block size-1.5 rounded-full bg-kumo-brand" />
                      )}
                    </FilterPill>
                  ))}
                </div>

                {projectsWithObjectives.length > 1 && (
                  <div className="w-44">
                    <SelectField
                      aria-label="Filter by project"
                      className="w-full"
                      value={projectFilter}
                      onChange={setProjectFilter}
                      options={[
                        { value: "all", label: "All projects" },
                        ...projectsWithObjectives.map((p) => ({
                          value: p.id,
                          label: p.name,
                          hint: p.key
                        }))
                      ]}
                    />
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setHideClosed((v) => !v)}
                  aria-pressed={hideClosed}
                  className={cn(
                    "ml-auto rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                    hideClosed
                      ? "border-kumo-brand/40 bg-kumo-brand-tint text-kumo-link"
                      : "border-kumo-line bg-kumo-base text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
                  )}
                >
                  {hideClosed ? "Hiding closed" : "Hide closed"}
                </button>
              </div>
            )}

            {isLoading || !okr ? (
              <div className="py-6 text-sm text-kumo-subtle">Loading…</div>
            ) : objectives.length === 0 ? (
              <div className="rounded-lg border border-dashed border-kumo-line bg-kumo-base p-10 text-center space-y-2">
                <div className="text-sm font-medium text-kumo-default">
                  No objectives for {okr.quarter} yet
                </div>
                <p className="text-xs text-kumo-subtle">
                  Keep objectives short and outcome-focused — detailed plans live in tasks and notes.
                </p>
                <div className="pt-2">
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<PlusIcon size={14} />}
                    onClick={() => setEditor({ kind: "objective" })}
                  >
                    Add objective
                  </Button>
                </div>
              </div>
            ) : visibleObjectives.length === 0 ? (
              <div className="rounded-lg border border-dashed border-kumo-line bg-kumo-base p-8 text-center space-y-2">
                <div className="text-sm text-kumo-subtle">No objectives match these filters.</div>
                {hasActiveFilter && (
                  <button
                    type="button"
                    className="text-xs font-medium text-kumo-brand hover:underline"
                    onClick={() => {
                      setMonthFilter("all");
                      setProjectFilter("all");
                      setHideClosed(false);
                    }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {visibleObjectives.map((objective) => (
                  <ObjectiveCard
                    key={objective.id}
                    objective={objective}
                    months={monthFilter === "all" ? okr.months : [monthFilter]}
                    singleMonth={monthFilter !== "all"}
                    currentMonth={periods?.month}
                    project={objective.projectId ? projectById.get(objective.projectId) : undefined}
                    historyFor={historyFor}
                    onToggleHistory={(id) => setHistoryFor(historyFor === id ? null : id)}
                    onEdit={setEditor}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <ReviewsView
          quarter={quarter}
          reviews={allReviews}
          isLoading={reviewsLoading}
          onEdit={(review) =>
            setEditor({
              kind: "review",
              type: reviewTypeOf(review),
              period: reviewPeriodOf(review),
              existing: review
            })
          }
          onNewWeekly={() =>
            periods && setEditor({ kind: "review", type: "weekly", period: periods.week })
          }
          onNewMonthly={() =>
            periods && setEditor({ kind: "review", type: "monthly", period: periods.month })
          }
        />
      )}

      {editor?.kind === "objective" && quarter && (
        <ObjectiveForm
          quarter={quarter}
          objective={editor.objective}
          projects={projects ?? []}
          onClose={() => setEditor(null)}
        />
      )}
      {editor?.kind === "key-result" && okr && (
        <KeyResultForm
          objective={editor.objective}
          keyResult={editor.keyResult}
          months={okr.months}
          defaultMonth={
            periods && okr.months.includes(periods.month) ? periods.month : okr.months[0]!
          }
          onClose={() => setEditor(null)}
        />
      )}
      {editor?.kind === "score" && (
        <ScoreForm keyResult={editor.keyResult} onClose={() => setEditor(null)} />
      )}
      {editor?.kind === "review" && (
        <ReviewForm
          type={editor.type}
          period={editor.period}
          existing={
            editor.existing ??
            allReviews.find(
              (r) => reviewTypeOf(r) === editor.type && reviewPeriodOf(r) === editor.period
            )
          }
          onClose={() => setEditor(null)}
        />
      )}
    </div>
  );
}

function FilterPill({
  active,
  onClick,
  children
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "bg-kumo-brand-tint text-kumo-link"
          : "text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
      )}
    >
      {children}
    </button>
  );
}

function QuarterSummaryBar({
  summary,
  latestWeekly,
  onOpenReviews
}: {
  summary: ReturnType<typeof summarizeQuarter>;
  latestWeekly: Entity | null;
  onOpenReviews: () => void;
}) {
  const segments = [
    { label: "on track", count: summary.onTrack, color: "bg-kumo-success" },
    { label: "at risk", count: summary.atRisk, color: "bg-kumo-warning" },
    { label: "behind", count: summary.behind, color: "bg-kumo-danger" },
    {
      label: "unscored",
      count: summary.unscored,
      color: "bg-(--text-color-kumo-subtle)/30 dark:bg-(--text-color-kumo-subtle)/45"
    }
  ].filter((s) => s.count > 0);

  const latestTop5Count = latestWeekly ? reviewTop5Of(latestWeekly).length : 0;

  return (
    <div className="rounded-lg border border-kumo-line bg-kumo-base p-4 space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2 text-xs tabular-nums">
        <div className="flex items-baseline gap-2">
          <span
            className={cn(
              "inline-flex items-center rounded px-2 py-0.5 font-mono text-sm font-semibold",
              scoreTone(summary.average)
            )}
          >
            {summary.average === null ? "—" : summary.average.toFixed(2)}
          </span>
          <span className="text-kumo-subtle">
            avg · <span className="font-medium text-kumo-default">{summary.objectivesActive}</span> active{" "}
            {summary.objectivesActive === 1 ? "objective" : "objectives"} ·{" "}
            <span className="font-medium text-kumo-default">{summary.scored}</span>/{summary.total} KRs
            scored
          </span>
        </div>

        {segments.length > 0 && (
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 sm:ml-auto">
            {segments.map(({ label, count, color }) => (
              <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap text-kumo-subtle">
                <span className={`size-2 rounded-full ${color}`} />
                <span className="font-semibold text-kumo-default">{count}</span> {label}
              </span>
            ))}
          </div>
        )}
      </div>

      {summary.total > 0 && (
        <div
          className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-kumo-tint"
          role="progressbar"
          aria-label="Quarter key result scores"
          aria-valuenow={summary.scored}
          aria-valuemin={0}
          aria-valuemax={summary.total}
        >
          {segments.map(({ label, count, color }) => (
            <span
              key={label}
              className={color}
              style={{ width: `${(count / summary.total) * 100}%` }}
              title={`${count} ${label}`}
            />
          ))}
        </div>
      )}

      {latestWeekly && (
        <div className="flex items-center justify-between gap-2 border-t border-kumo-hairline pt-2.5 text-xs">
          <span className="flex min-w-0 items-center gap-2 text-kumo-subtle">
            <NotebookIcon size={14} className="shrink-0 text-kumo-brand" />
            <span className="truncate">
              Latest review:{" "}
              <span className="font-medium text-kumo-default">
                {reviewPeriodOf(latestWeekly) || latestWeekly.title}
              </span>
              {latestTop5Count > 0 && ` · ${latestTop5Count} Top 5 items`}
            </span>
          </span>
          <button
            type="button"
            onClick={onOpenReviews}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-kumo-link hover:underline"
          >
            Open reviews
            <ArrowRightIcon size={12} />
          </button>
        </div>
      )}
    </div>
  );
}

function ObjectiveCard({
  objective,
  months,
  singleMonth,
  currentMonth,
  project,
  historyFor,
  onToggleHistory,
  onEdit
}: {
  objective: Objective;
  months: string[];
  singleMonth: boolean;
  currentMonth: string | undefined;
  project: Project | undefined;
  historyFor: string | null;
  onToggleHistory: (id: string) => void;
  onEdit: (editor: Editor) => void;
}) {
  const closed = objective.status === "done" || objective.status === "rejected";
  const [collapsed, setCollapsed] = useState(closed);
  const [notesOpen, setNotesOpen] = useState(false);
  const summary = useMemo(() => summarizeKeyResults(objective.keyResults), [objective.keyResults]);
  const noteExcerpt = useMemo(
    () => (objective.body.trim() ? excerptMarkdown(objective.body, 110) : ""),
    [objective.body]
  );

  return (
    <section
      className={cn(
        "overflow-hidden rounded-lg border border-kumo-line bg-kumo-base",
        closed && "opacity-75"
      )}
    >
      <div className="px-4 py-3 space-y-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? "Expand objective" : "Collapse objective"}
            aria-expanded={!collapsed}
            className="-ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
          >
            {collapsed ? <CaretRightIcon size={13} /> : <CaretDownIcon size={13} />}
          </button>

          <Badge variant={objective.tierRank < 10 ? "info" : "secondary"}>{objective.tier}</Badge>

          {project && (
            <span className="flex min-w-0 items-center gap-1.5 text-xs">
              <ProjectIcon color={project.color} icon={project.icon} size={11} />
              <ProjectKey project={project} className="shrink-0" />
              <span className="hidden truncate text-kumo-subtle sm:inline">{project.name}</span>
            </span>
          )}

          {objective.key && (
            <span className="shrink-0 font-mono text-xxs text-kumo-placeholder">{objective.key}</span>
          )}

          {objective.status !== "open" && (
            <Badge variant="secondary">{STATUS_LABEL[objective.status as OkrStatus]}</Badge>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {summary.total > 0 && (
              <div
                className="hidden items-center gap-2 text-xs tabular-nums sm:flex"
                title={`${summary.scored} of ${summary.total} key results scored`}
              >
                <div className="h-1.5 w-14 overflow-hidden rounded-full bg-kumo-tint">
                  <div
                    className={`h-full rounded-full ${scoreBarTone(summary.average)}`}
                    style={{
                      width: `${summary.average === null ? 0 : Math.min(100, Math.round(summary.average * 100))}%`
                    }}
                  />
                </div>
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 font-mono text-xxs font-medium",
                    scoreTone(summary.average)
                  )}
                >
                  {summary.average === null ? "—" : summary.average.toFixed(2)}
                </span>
                <span className="text-xxs text-kumo-placeholder">
                  {summary.scored}/{summary.total}
                </span>
              </div>
            )}

            <IconButton label="Add key result" onClick={() => onEdit({ kind: "key-result", objective })}>
              <PlusIcon size={14} />
            </IconButton>

            <DropdownMenu>
              <DropdownMenu.Trigger
                render={
                  <Button
                    size="sm"
                    shape="square"
                    variant="ghost"
                    icon={<DotsThreeIcon size={18} />}
                    aria-label="Objective options"
                  />
                }
              />
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item onClick={() => onEdit({ kind: "objective", objective })}>
                  Edit objective
                </DropdownMenu.Item>
                <DropdownMenu.Item onClick={() => onToggleHistory(objective.id)}>
                  {historyFor === objective.id ? "Hide history" : "Change history"}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        </div>

        <h2 className="pl-7 text-base font-semibold leading-snug text-kumo-default wrap-anywhere">
          {objective.title}
        </h2>

        {noteExcerpt && (
          <div className="pl-7">
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              aria-expanded={notesOpen}
              className="group inline-flex max-w-full items-center gap-1.5 rounded text-left text-xs text-kumo-subtle hover:text-kumo-default"
            >
              <FileTextIcon size={13} className="shrink-0 text-kumo-placeholder group-hover:text-kumo-brand" />
              <span className="truncate">{notesOpen ? "Hide notes" : noteExcerpt}</span>
            </button>
            {notesOpen && (
              <div className="mt-2 rounded-md border border-kumo-hairline bg-kumo-canvas/70 px-3 py-2.5">
                <Markdown>{objective.body}</Markdown>
              </div>
            )}
          </div>
        )}

        {historyFor === objective.id && (
          <div className="pl-7">
            <History entityId={objective.id} />
          </div>
        )}
      </div>

      {!collapsed && (
        <div className="border-t border-kumo-hairline">
          {objective.keyResults.length === 0 ? (
            <div className="flex items-center justify-between px-4 py-2.5 text-xs text-kumo-placeholder">
              <span>No key results yet.</span>
              <button
                type="button"
                className="font-medium text-kumo-brand hover:underline"
                onClick={() => onEdit({ kind: "key-result", objective })}
              >
                + Add key result
              </button>
            </div>
          ) : (
            months.map((month) => {
              const krs = objective.keyResults.filter((kr) => kr.month === month);
              if (!krs.length) return null;
              return (
                <div key={month}>
                  {!singleMonth && (
                    <div className="flex items-center gap-2 bg-kumo-tint/35 px-4 py-1 text-xxs font-medium uppercase tracking-wide text-kumo-placeholder">
                      <span>{formatMonth(month)}</span>
                      {month === currentMonth && (
                        <span className="normal-case tracking-normal text-kumo-brand">· this month</span>
                      )}
                    </div>
                  )}
                  <div className="divide-y divide-kumo-hairline">
                    {krs.map((kr) => (
                      <KeyResultRow
                        key={kr.id}
                        keyResult={kr}
                        showHistory={historyFor === kr.id}
                        onToggleHistory={() => onToggleHistory(kr.id)}
                        onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
                        onScore={() => onEdit({ kind: "score", keyResult: kr })}
                      />
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}

function KeyResultRow({
  keyResult,
  showHistory,
  onToggleHistory,
  onEdit,
  onScore
}: {
  keyResult: KeyResult;
  showHistory: boolean;
  onToggleHistory: () => void;
  onEdit: () => void;
  onScore: () => void;
}) {
  const closed = keyResult.status === "done" || keyResult.status === "rejected";
  const [notesOpen, setNotesOpen] = useState(false);
  const hasNotes = Boolean(keyResult.body.trim());

  return (
    <div className="group px-4 py-2.5 transition-colors hover:bg-kumo-tint/25">
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={onScore}
          title="Score this key result (0–1)"
          className={cn(
            "mt-0.5 w-11 shrink-0 rounded py-0.5 text-center font-mono text-xs font-medium tabular-nums transition-shadow hover:ring-2 hover:ring-kumo-brand/40",
            scoreTone(keyResult.score)
          )}
        >
          {keyResult.score === null ? "—" : keyResult.score.toFixed(1)}
        </button>

        <div className="min-w-0 flex-1 space-y-1">
          <div
            className={cn(
              "text-sm leading-snug wrap-anywhere",
              closed ? "line-through text-kumo-subtle" : "text-kumo-default"
            )}
          >
            {keyResult.title}
          </div>

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xxs text-kumo-placeholder">
            {keyResult.key && <span className="font-mono">{keyResult.key}</span>}
            {keyResult.status !== "open" && (
              <span className="rounded bg-kumo-tint px-1.5 py-0.5 text-kumo-subtle">
                {STATUS_LABEL[keyResult.status as OkrStatus]}
              </span>
            )}
            {keyResult.dueAt && (
              <span className="tabular-nums sm:hidden">Due {keyResult.dueAt.slice(0, 10)}</span>
            )}
            {hasNotes && (
              <button
                type="button"
                onClick={() => setNotesOpen((v) => !v)}
                aria-expanded={notesOpen}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors",
                  notesOpen
                    ? "bg-kumo-brand-tint text-kumo-link"
                    : "bg-kumo-tint/70 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
                )}
              >
                <FileTextIcon size={11} />
                {notesOpen ? "Hide notes" : "Notes"}
              </button>
            )}
          </div>

          {hasNotes && notesOpen && (
            <div className="mt-2 rounded-md border border-kumo-hairline bg-kumo-canvas/70 px-3 py-2.5">
              <Markdown>{keyResult.body}</Markdown>
            </div>
          )}

          {showHistory && <History entityId={keyResult.id} />}
        </div>

        <span className="hidden w-24 shrink-0 pt-0.5 text-right text-xs tabular-nums text-kumo-subtle sm:block">
          {keyResult.dueAt ? keyResult.dueAt.slice(0, 10) : ""}
        </span>

        <div className="flex shrink-0 items-center sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100">
          <IconButton label="Change history" onClick={onToggleHistory}>
            <ClockCounterClockwiseIcon size={14} />
          </IconButton>
          <IconButton label="Edit key result" onClick={onEdit}>
            <PencilSimpleIcon size={14} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

function ReviewsView({
  quarter,
  reviews,
  isLoading,
  onEdit,
  onNewWeekly,
  onNewMonthly
}: {
  quarter: string | null;
  reviews: Entity[];
  isLoading: boolean;
  onEdit: (review: Entity) => void;
  onNewWeekly: () => void;
  onNewMonthly: () => void;
}) {
  const isMobile = useIsMobile();
  const drawer = useDrawer();
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const counts = useMemo(
    () => ({
      all: reviews.length,
      weekly: reviews.filter((r) => reviewTypeOf(r) === "weekly").length,
      monthly: reviews.filter((r) => reviewTypeOf(r) === "monthly").length
    }),
    [reviews]
  );

  const filtered = useMemo(
    () => (filter === "all" ? reviews : reviews.filter((r) => reviewTypeOf(r) === filter)),
    [reviews, filter]
  );

  const selected = useMemo(() => {
    if (!filtered.length) return null;
    if (selectedId) {
      const match = filtered.find((r) => r.id === selectedId);
      if (match) return match;
    }
    return isMobile ? null : filtered[0]!;
  }, [filtered, selectedId, isMobile]);

  if (isLoading) {
    return (
      <div className="page-frame max-w-4xl text-sm text-kumo-subtle">
        Loading reviews…
      </div>
    );
  }

  if (reviews.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        <div className="page-frame max-w-4xl">
          <div className="rounded-lg border border-dashed border-kumo-line bg-kumo-base p-10 text-center space-y-2">
            <div className="text-sm font-medium text-kumo-default">
              No reviews for {quarter ?? "this quarter"} yet
            </div>
            <p className="text-xs text-kumo-subtle">
              Record a weekly review with your Top 5 focus items, or a brief monthly check-in.
            </p>
            <div className="flex justify-center gap-2 pt-2">
              <Button size="sm" onClick={onNewMonthly}>
                Monthly check
              </Button>
              <Button size="sm" variant="primary" icon={<PlusIcon size={14} />} onClick={onNewWeekly}>
                Weekly review
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const showList = !isMobile || !selected;
  const showDetail = !isMobile || Boolean(selected);

  return (
    <div className="flex min-h-0 flex-1">
      {showList && (
        <aside
          aria-label="Reviews list"
          className="flex w-full shrink-0 flex-col border-r border-kumo-line bg-kumo-base md:w-72 lg:w-80"
        >
          <div className="flex items-center gap-1 border-b border-kumo-hairline p-2.5">
            <FilterPill active={filter === "all"} onClick={() => setFilter("all")}>
              All <span className="ml-0.5 tabular-nums opacity-75">{counts.all}</span>
            </FilterPill>
            <FilterPill active={filter === "weekly"} onClick={() => setFilter("weekly")}>
              Weekly <span className="ml-0.5 tabular-nums opacity-75">{counts.weekly}</span>
            </FilterPill>
            <FilterPill active={filter === "monthly"} onClick={() => setFilter("monthly")}>
              Monthly <span className="ml-0.5 tabular-nums opacity-75">{counts.monthly}</span>
            </FilterPill>
          </div>

          <div className="min-h-0 flex-1 divide-y divide-kumo-hairline overflow-y-auto scrollbar-thin">
            {filtered.length === 0 ? (
              <div className="p-4 text-xs text-kumo-placeholder">No matching reviews.</div>
            ) : (
              filtered.map((review) => {
                const type = reviewTypeOf(review);
                const period = reviewPeriodOf(review);
                const top5 = reviewTop5Of(review);
                const active = selected?.id === review.id;
                const snippet =
                  top5[0]?.title ?? excerptMarkdown(review.body, 80) ?? "";
                return (
                  <button
                    key={review.id}
                    type="button"
                    onClick={() => setSelectedId(review.id)}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "w-full px-3.5 py-3 text-left transition-colors",
                      active ? "bg-kumo-brand-tint/70" : "hover:bg-kumo-tint/60"
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "font-mono text-xs font-semibold tabular-nums",
                          active ? "text-kumo-link" : "text-kumo-default"
                        )}
                      >
                        {period || review.title}
                      </span>
                      <Badge variant={type === "weekly" ? "info" : "secondary"}>
                        {type === "weekly" ? "Weekly" : "Monthly"}
                      </Badge>
                      {top5.length > 0 && (
                        <span className="ml-auto text-xxs tabular-nums text-kumo-subtle">
                          Top {top5.length}
                        </span>
                      )}
                    </div>
                    {snippet && (
                      <div className="mt-1 truncate text-xs text-kumo-subtle">{snippet}</div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>
      )}

      {showDetail && (
        <div className="min-w-0 flex-1 overflow-y-auto scrollbar-thin">
          {selected ? (
            <div className="mx-auto max-w-3xl space-y-5 px-4 py-5 sm:px-8 sm:py-6">
              {isMobile && (
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-kumo-link hover:underline"
                >
                  <ArrowLeftIcon size={13} />
                  All reviews
                </button>
              )}

              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-kumo-hairline pb-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Badge variant={reviewTypeOf(selected) === "weekly" ? "info" : "secondary"}>
                      {reviewTypeOf(selected) === "weekly" ? "Weekly review" : "Monthly check"}
                    </Badge>
                    {reviewPeriodOf(selected) && (
                      <span className="font-mono text-xs text-kumo-subtle">
                        {reviewPeriodOf(selected)}
                      </span>
                    )}
                    <span className="text-xxs text-kumo-placeholder">
                      Updated {selected.updatedAt.slice(0, 10)}
                    </span>
                  </div>
                  <h2 className="text-lg font-semibold text-kumo-default">{selected.title}</h2>
                </div>

                <Button
                  size="sm"
                  icon={<PencilSimpleIcon size={14} />}
                  onClick={() => onEdit(selected)}
                >
                  Edit
                </Button>
              </div>

              {reviewTop5Of(selected).length > 0 && (
                <section className="rounded-lg border border-kumo-line bg-kumo-base p-4 space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
                    Top 5 Focus
                  </h3>
                  <ol className="space-y-2.5">
                    {reviewTop5Of(selected).map((item, i) => (
                      <Top5ItemRow
                        key={`${selected.id}-${i}`}
                        index={i + 1}
                        item={item}
                        refsById={selected.refs}
                        onOpenRef={(refId) => drawer.open(refId)}
                      />
                    ))}
                  </ol>
                </section>
              )}

              {selected.body.trim() ? (
                <article className="rounded-lg border border-kumo-line bg-kumo-base p-5">
                  <Markdown prose>{selected.body}</Markdown>
                </article>
              ) : (
                <div className="text-xs text-kumo-placeholder">No review notes recorded.</div>
              )}
            </div>
          ) : (
            <div className="p-8 text-center text-sm text-kumo-subtle">
              Select a review to read.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Top5ItemRow({
  index,
  item,
  refsById,
  onOpenRef
}: {
  index: number;
  item: ReviewTop5Item;
  refsById: Record<string, EntityRef> | undefined;
  onOpenRef: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const resolved = useMemo(() => {
    if (!item.refIds?.length || !refsById) return [];
    const out: EntityRef[] = [];
    for (const id of item.refIds) {
      const ref = refsById[id];
      if (ref) out.push(ref);
    }
    return out;
  }, [item.refIds, refsById]);

  return (
    <li className="flex items-start gap-2.5 text-sm">
      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-kumo-brand-tint font-mono text-xxs font-semibold text-kumo-link">
        {index}
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-kumo-default wrap-anywhere">{item.title}</span>
          {resolved.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className={cn(
                "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-xxs font-medium transition-colors",
                open
                  ? "bg-kumo-brand-tint text-kumo-link"
                  : "bg-kumo-tint/80 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
              )}
            >
              {resolved.length} {resolved.length === 1 ? "task" : "tasks"}
              {open ? <CaretDownIcon size={11} /> : <CaretRightIcon size={11} />}
            </button>
          )}
        </div>
        {open && resolved.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {resolved.map((ref) => {
              const done = ref.status === "done" || ref.status === "rejected";
              const label = ref.ref.includes("/") ? ref.title : ref.ref;
              return (
                <button
                  key={ref.id}
                  type="button"
                  title={`${ref.ref} · ${ref.title}`}
                  onClick={() => onOpenRef(ref.id)}
                  className={cn(
                    "inline-flex max-w-52 items-center gap-1.5 rounded border border-kumo-line bg-kumo-canvas px-2 py-0.5 text-xxs transition-colors hover:border-kumo-brand/50 hover:bg-kumo-brand-tint/40",
                    done ? "text-kumo-subtle line-through" : "text-kumo-link"
                  )}
                >
                  <span className={ref.ref.includes("/") ? "truncate" : "font-mono font-medium"}>
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </li>
  );
}

function History({ entityId }: { entityId: string }) {
  const { data, isLoading } = useWorklog(entityId);
  if (isLoading) return <div className="py-1 text-xxs text-kumo-subtle">Loading history…</div>;
  if (!data?.length) return <div className="py-1 text-xxs text-kumo-subtle">No changes recorded.</div>;
  return (
    <ol className="my-2 space-y-1.5 border-l-2 border-kumo-line pl-3">
      {data.map((entry) => (
        <li key={entry.id} className="text-xxs">
          <span className="font-mono text-kumo-placeholder">
            {entry.createdAt.slice(0, 16).replace("T", " ")}
          </span>
          <div className="whitespace-pre-wrap text-kumo-subtle">{entry.body}</div>
        </li>
      ))}
    </ol>
  );
}

function ObjectiveForm({
  quarter,
  objective,
  projects,
  onClose
}: {
  quarter: string;
  objective?: Objective;
  projects: Project[];
  onClose: () => void;
}) {
  const [projectId, setProjectId] = useState(objective?.projectId ?? projects[0]?.id ?? "");
  const [tier, setTier] = useState(objective?.tier ?? "");
  const [title, setTitle] = useState(objective?.title ?? "");
  const [body, setBody] = useState(objective?.body ?? "");
  const [status, setStatus] = useState<OkrStatus>((objective?.status as OkrStatus) ?? "open");
  const [reason, setReason] = useState("");
  const save = useOkrMutation(() =>
    objective
      ? api.updateObjective(objective.id, {
          title: title.trim(),
          body,
          tier: tier.trim(),
          status,
          ...(reason.trim() ? { reason: reason.trim() } : {})
        })
      : api.createObjective({ projectId, quarter, title: title.trim(), body, tier: tier.trim() })
  );
  const valid = title.trim() && tier.trim() && (objective || projectId);

  return (
    <FormDialog
      title={objective ? `Edit objective${objective.key ? ` · ${objective.key}` : ""}` : `New objective · ${quarter}`}
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={Boolean(valid) && !save.isPending}
      pending={save.isPending}
      error={save.error}
    >
      {!objective && (
        <SelectField
          label="Project"
          className="w-full"
          value={projectId}
          onChange={setProjectId}
          placeholder="Pick a project"
          options={projects.map((p) => ({ value: p.id, label: p.name, hint: p.key }))}
        />
      )}
      <Input
        label="Tier"
        className="w-full"
        list="okr-tiers"
        placeholder="P0, P3, Side 1…"
        value={tier}
        onChange={(e) => setTier(e.target.value)}
      />
      <datalist id="okr-tiers">
        {TIER_SUGGESTIONS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <Input
        label="Objective"
        description="One crisp outcome sentence (keep under ~80 characters)."
        className="w-full"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <InputArea
        label="Notes (optional, brief bullets)"
        placeholder="2–3 short bullets on scope or guardrails. Detailed plans belong in tasks."
        className="h-24 w-full resize-y py-1.5 text-sm"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {objective && (
        <>
          <StatusSelect value={status} onChange={setStatus} />
          <Input
            label="Reason for the change"
            className="w-full"
            placeholder="New information, not a new idea"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </>
      )}
    </FormDialog>
  );
}

function KeyResultForm({
  objective,
  keyResult,
  months,
  defaultMonth,
  onClose
}: {
  objective: Objective;
  keyResult?: KeyResult;
  months: string[];
  defaultMonth: string;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(keyResult?.title ?? "");
  const [body, setBody] = useState(keyResult?.body ?? "");
  const [month, setMonth] = useState(keyResult?.month ?? defaultMonth);
  const [due, setDue] = useState(keyResult?.dueAt?.slice(0, 10) ?? "");
  const [status, setStatus] = useState<OkrStatus>((keyResult?.status as OkrStatus) ?? "open");
  const [reason, setReason] = useState("");
  const dueAt = due ? `${due}T12:00:00.000Z` : null;

  const planChanged =
    !!keyResult &&
    (title.trim() !== (keyResult.title ?? "") ||
      body !== keyResult.body ||
      month !== keyResult.month ||
      (keyResult.dueAt?.slice(0, 10) ?? "") !== due);
  const needsReason = planChanged && !reason.trim();

  const save = useOkrMutation(() =>
    keyResult
      ? api.updateKeyResult(keyResult.id, {
          ...(planChanged ? { title: title.trim(), body, month, dueAt } : {}),
          status,
          ...(reason.trim() ? { reason: reason.trim() } : {})
        })
      : api.createKeyResult({ objectiveId: objective.id, title: title.trim(), body, month, dueAt })
  );

  return (
    <FormDialog
      title={keyResult ? `Edit key result${keyResult.key ? ` · ${keyResult.key}` : ""}` : `New key result · ${objective.title}`}
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={Boolean(title.trim()) && !needsReason && !save.isPending}
      pending={save.isPending}
      error={save.error}
    >
      <Input
        label="Key result"
        description="Measurable single-clause outcome (aim for <= 100 characters)."
        className="w-full"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <div className="grid grid-cols-2 gap-3">
        <SelectField
          label="Month"
          className="w-full"
          value={month}
          onChange={setMonth}
          options={months.map((m) => ({ value: m, label: formatMonth(m) }))}
        />
        <DateField label="Due date" className="w-full" value={due} onChange={setDue} />
      </div>
      <InputArea
        label="Details (optional)"
        placeholder="1–3 short bullets of acceptance criteria; keep progress updates in tasks."
        className="h-20 w-full resize-y py-1.5 text-sm"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {keyResult && (
        <>
          <StatusSelect value={status} onChange={setStatus} />
          <Input
            label={planChanged ? "Reason for the change (required)" : "Reason for the change"}
            className="w-full"
            placeholder="New information, not a new idea"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </>
      )}
    </FormDialog>
  );
}

function ScoreForm({ keyResult, onClose }: { keyResult: KeyResult; onClose: () => void }) {
  const [score, setScore] = useState(keyResult.score === null ? "" : String(keyResult.score));
  const [note, setNote] = useState("");
  const parsed = score.trim() === "" ? null : Number(score);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1);
  const save = useOkrMutation(() =>
    api.scoreKeyResult(keyResult.id, { score: parsed, ...(note.trim() ? { note: note.trim() } : {}) })
  );
  return (
    <FormDialog
      title={`Score · ${keyResult.title}`}
      width="sm:w-md"
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={valid && !save.isPending}
      pending={save.isPending}
      error={save.error}
    >
      <Input
        label="Score (0–1)"
        description="0.7 is on target. Leave blank to clear."
        type="number"
        min={0}
        max={1}
        step={0.1}
        className="w-full"
        value={score}
        onChange={(e) => setScore(e.target.value)}
        autoFocus
      />
      <Input
        label="Note"
        placeholder="1–2 sentences on what shipped or blocked it"
        className="w-full"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
    </FormDialog>
  );
}

function ReviewForm({
  type,
  period,
  existing,
  onClose
}: {
  type: ReviewType;
  period: string;
  existing?: Entity;
  onClose: () => void;
}) {
  const existingTop = existing ? reviewTop5Of(existing) : [];
  const [reviewType, setReviewType] = useState<ReviewType>(type);
  const { data: periods } = useOkrCurrent();
  const [dates, setDates] = useState<Partial<Record<ReviewType, string>>>({ [type]: period });
  const reviewPeriod = dates[reviewType] ?? (reviewType === "weekly" ? periods?.week : periods?.month) ?? "";
  const [body, setBody] = useState(existing?.body ?? "");
  const [items, setItems] = useState(() =>
    Array.from({ length: 5 }, (_, i) => ({
      title: existingTop[i]?.title ?? "",
      refs: (existingTop[i]?.refIds ?? [])
        .map((id) => existing?.refs?.[id]?.ref ?? id.slice(0, 8))
        .join(", ")
    }))
  );
  const save = useOkrMutation(async () => {
    const top5 = [];
    for (const item of reviewType === "weekly" ? items : []) {
      if (!item.title.trim()) continue;
      top5.push({ title: item.title.trim(), refIds: await parseRefs(item.refs) });
    }
    return api.recordReview({ type: reviewType, period: reviewPeriod.trim(), body, top5 });
  });

  return (
    <FormDialog
      title={reviewType === "weekly" ? "Weekly review" : "Monthly check"}
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={Boolean(reviewPeriod.trim()) && !save.isPending}
      pending={save.isPending}
      error={save.error}
    >
      <div className="grid grid-cols-2 gap-3">
        <SelectField<ReviewType>
          label="Type"
          className="w-full"
          value={reviewType}
          onChange={setReviewType}
          options={[
            { value: "weekly", label: "Weekly review" },
            { value: "monthly", label: "Monthly check" }
          ]}
        />
        <Input
          label={reviewType === "weekly" ? "Week" : "Month"}
          className="w-full"
          value={reviewPeriod}
          onChange={(e) => setDates({ ...dates, [reviewType]: e.target.value })}
        />
      </div>
      {reviewType === "weekly" && (
        <div className="grid grid-cols-[1rem_minmax(0,1fr)_minmax(6rem,34%)] items-center gap-2 sm:grid-cols-[1.5rem_minmax(0,1fr)_9rem]">
          <div className="col-span-full text-sm font-medium">Top 5</div>
          <span className="col-start-2 text-xs font-medium text-kumo-subtle">Focus</span>
          <span className="text-xs font-medium text-kumo-subtle">Task IDs</span>
          {items.map((item, i) => (
            <div key={i} className="contents">
              <span className="text-xs tabular-nums text-kumo-subtle">{i + 1}.</span>
              <Input
                aria-label={`Focus ${i + 1}`}
                className="w-full"
                placeholder={i === 0 ? "Short focus line (put IDs on the right)" : undefined}
                value={item.title}
                onChange={(e) =>
                  setItems(items.map((it, j) => (j === i ? { ...it, title: e.target.value } : it)))
                }
              />
              <Input
                aria-label={`Task IDs ${i + 1}`}
                className="w-full font-mono text-xs"
                placeholder={i === 0 ? "BOT-55" : undefined}
                value={item.refs}
                onChange={(e) =>
                  setItems(items.map((it, j) => (j === i ? { ...it, refs: e.target.value } : it)))
                }
              />
            </div>
          ))}
        </div>
      )}
      <InputArea
        label="Summary (concise bullets)"
        placeholder="Outcomes, blockers, and decisions in brief bullets — link tasks instead of retelling full worklogs."
        className="h-28 w-full resize-y py-1.5 text-sm"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
    </FormDialog>
  );
}

function StatusSelect({ value, onChange }: { value: OkrStatus; onChange: (s: OkrStatus) => void }) {
  return (
    <SelectField
      label="Status"
      className="w-full"
      value={value}
      onChange={onChange}
      options={OKR_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
    />
  );
}

function FormDialog({
  title,
  width = "sm:w-xl",
  onClose,
  onSubmit,
  canSubmit,
  pending,
  error,
  children
}: {
  title: string;
  width?: string;
  onClose: () => void;
  onSubmit: () => Promise<void>;
  canSubmit: boolean;
  pending: boolean;
  error: unknown;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog className={width}>
        <div className="flex h-11 items-center justify-between border-b border-kumo-hairline pl-4 pr-2">
          <Dialog.Title className="truncate text-base font-semibold text-kumo-default">{title}</Dialog.Title>
          <Button variant="ghost" size="sm" shape="square" icon={<XIcon size={14} />} aria-label="Close" onClick={onClose} />
        </div>
        <form
          className="max-h-[75vh] space-y-4 overflow-y-auto p-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (canSubmit) onSubmit().catch(() => undefined);
          }}
        >
          {children}
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {pending ? "Saving…" : "Save"}
            </Button>
          </div>
          {error != null && <div className="break-words text-xs text-kumo-danger">{(error as Error).message}</div>}
        </form>
      </Dialog>
    </Dialog.Root>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button variant="ghost" size="sm" shape="square" icon={children} aria-label={label} title={label} onClick={onClick} />
  );
}

function Markdown({ children, prose = false }: { children: string; prose?: boolean }) {
  return (
    <div
      className={cn(
        "leading-relaxed text-kumo-subtle [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_code]:rounded [&_code]:bg-kumo-tint [&_code]:px-1 [&_strong]:font-semibold [&_strong]:text-kumo-default",
        prose
          ? "space-y-2.5 text-sm [&_h1]:pt-2 [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-kumo-default [&_h2]:pt-2 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-kumo-default [&_h3]:pt-1 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-kumo-default [&_li]:my-0.5 [&_blockquote]:border-l-2 [&_blockquote]:border-kumo-line [&_blockquote]:pl-3 [&_blockquote]:italic"
          : "space-y-1.5 text-xs [&_h2]:pt-1 [&_h2]:font-semibold [&_h2]:text-kumo-default"
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}
