import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Popover } from "@cloudflare/kumo/components/popover";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { cn } from "@cloudflare/kumo/utils";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CircleHalfIcon,
  CircleIcon,
  DotsThreeIcon,
  FileTextIcon,
  NotebookIcon,
  PencilSimpleIcon,
  PlusIcon,
  ProhibitIcon,
  TargetIcon,
  TrashIcon,
  WarningCircleIcon,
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
  type OutcomeStatus,
  type Project,
  type ReviewOutcomeItem,
  type ReviewTopItem,
  type ReviewType
} from "../api/types";
import { DateField } from "../components/DateField";
import { ProjectIcon, ProjectKey } from "../components/ProjectIcon";
import { SelectField } from "../components/SelectField";
import { useDrawer } from "../hooks/useDrawer";
import { useIsMobile } from "../hooks/useIsMobile";
import {
  excerptMarkdown,
  formatIsoWeekRange,
  formatMonth,
  formatPercent,
  formatQuarter,
  formatReviewHeading,
  formatReviewShortPeriod,
  formatShortDate,
  formatShortMonth,
  normalizePercent,
  OKR_LIMITS,
  parseRefs,
  reviewMonthBucket,
  SCORE_PRESETS,
  scoreBarTone,
  scoreStatusLabel,
  scoreTextTone,
  shiftQuarter,
  STATUS_LABEL,
  summarizeKeyResults,
  summarizeQuarter,
  TIER_SUGGESTIONS
} from "../lib/okr";
import { usePageTitle } from "../lib/pageTitle";

type OkrTab = "objectives" | "reviews";
type MonthViewMode = "focus" | "all" | string;
type ReviewFilter = "all" | ReviewType;

type Editor =
  | { kind: "objective"; objective?: Objective }
  | { kind: "key-result"; objective: Objective; keyResult?: KeyResult }
  | { kind: "review"; type: ReviewType; period: string; existing?: Entity }
  | null;

interface ParsedReviewMeta {
  schemaVersion: number;
  type: ReviewType;
  period: string;
  outcomePeriod: string | null;
  summary: string;
  outcomes: ReviewOutcomeItem[];
  top5: ReviewTopItem[];
  blockers: string[];
  decisions: string[];
}

function parseReviewMeta(review: Entity): ParsedReviewMeta {
  const m = (review.metadata ?? {}) as Record<string, unknown>;
  return {
    schemaVersion: typeof m.schemaVersion === "number" ? m.schemaVersion : 1,
    type: m.type === "monthly" ? "monthly" : "weekly",
    period: typeof m.period === "string" ? m.period : "",
    outcomePeriod: typeof m.outcomePeriod === "string" ? m.outcomePeriod : null,
    summary: typeof m.summary === "string" ? m.summary : "",
    outcomes: Array.isArray(m.outcomes) ? (m.outcomes as ReviewOutcomeItem[]) : [],
    top5: Array.isArray(m.top5) ? (m.top5 as ReviewTopItem[]) : [],
    blockers: Array.isArray(m.blockers) ? (m.blockers as string[]) : [],
    decisions: Array.isArray(m.decisions) ? (m.decisions as string[]) : []
  };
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

  const isCurrent = quarter === periods?.quarter;
  const [editor, setEditor] = useState<Editor>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [monthView, setMonthView] = useState<MonthViewMode>("focus");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [hideClosed, setHideClosed] = useState<boolean>(false);

  // Default to "focus" (current month first) on the current quarter, "all" on past/future quarters.
  useEffect(() => {
    setMonthView(isCurrent ? "focus" : "all");
    setProjectFilter("all");
  }, [quarter, isCurrent]);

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

  const objectives = okr?.objectives ?? [];
  const allReviews = reviews ?? [];
  const latestWeekly = useMemo(
    () => allReviews.find((r) => parseReviewMeta(r).type === "weekly") ?? allReviews[0] ?? null,
    [allReviews]
  );

  const quarterSummary = useMemo(() => summarizeQuarter(objectives), [objectives]);
  const quarterYear = quarter ? Number(quarter.slice(0, 4)) : undefined;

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

  const effectiveMonthView: MonthViewMode =
    monthView === "focus" && (!isCurrent || !periods?.month || !okr?.months.includes(periods.month))
      ? "all"
      : monthView;

  const visibleObjectives = useMemo(() => {
    const specificMonth =
      effectiveMonthView !== "focus" && effectiveMonthView !== "all" ? effectiveMonthView : null;
    return objectives
      .filter((o) => {
        if (projectFilter !== "all" && o.projectId !== projectFilter) return false;
        if (hideClosed && (o.status === "done" || o.status === "rejected")) return false;
        if (specificMonth) {
          const matching = o.keyResults.filter(
            (kr) =>
              kr.month === specificMonth &&
              (!hideClosed || (kr.status !== "done" && kr.status !== "rejected"))
          );
          if (matching.length === 0) return false;
        }
        return true;
      })
      .map((o) => {
        if (!specificMonth && !hideClosed) return o;
        return {
          ...o,
          keyResults: o.keyResults.filter((kr) => {
            if (specificMonth && kr.month !== specificMonth) return false;
            if (hideClosed && (kr.status === "done" || kr.status === "rejected")) return false;
            return true;
          })
        };
      });
  }, [objectives, projectFilter, hideClosed, effectiveMonthView]);

  const hasActiveFilter =
    (effectiveMonthView !== "focus" && effectiveMonthView !== "all") ||
    projectFilter !== "all" ||
    hideClosed;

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
              {quarter ? formatQuarter(quarter) : "…"}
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
              type="button"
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
          <div className="page-frame max-w-4xl space-y-6">
            {!isLoading && okr && objectives.length > 0 && (
              <QuarterSummaryHeader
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
                  {isCurrent && periods?.month && okr.months.includes(periods.month) && (
                    <FilterPill
                      active={effectiveMonthView === "focus"}
                      onClick={() => setMonthView("focus")}
                    >
                      This month
                    </FilterPill>
                  )}
                  <FilterPill
                    active={effectiveMonthView === "all"}
                    onClick={() => setMonthView("all")}
                  >
                    All months
                  </FilterPill>
                  {okr.months.map((m) => (
                    <FilterPill
                      key={m}
                      active={effectiveMonthView === m}
                      onClick={() => setMonthView(m)}
                    >
                      {formatShortMonth(m)}
                      {m === periods?.month && (
                        <span className="ml-1 inline-block size-1.5 rounded-full bg-kumo-brand" />
                      )}
                    </FilterPill>
                  ))}
                </div>

                {projectsWithObjectives.length > 1 && (
                  <div className="w-40">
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
              <div className="rounded-xl border border-dashed border-kumo-line bg-kumo-base p-10 text-center space-y-2">
                <div className="text-sm font-medium text-kumo-default">
                  No objectives for {formatQuarter(okr.quarter)} yet
                </div>
                <p className="text-xs text-kumo-subtle">
                  Keep objectives short and outcome-focused — detailed plans belong in tasks and notes.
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
              <div className="rounded-xl border border-dashed border-kumo-line bg-kumo-base p-8 text-center space-y-2">
                <div className="text-sm text-kumo-subtle">No objectives match these filters.</div>
                {hasActiveFilter && (
                  <button
                    type="button"
                    className="text-xs font-medium text-kumo-brand hover:underline"
                    onClick={() => {
                      setMonthView(isCurrent ? "focus" : "all");
                      setProjectFilter("all");
                      setHideClosed(false);
                    }}
                  >
                    Reset filters
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                {visibleObjectives.map((objective) => (
                  <ObjectiveCard
                    key={`${objective.id}-${effectiveMonthView}`}
                    objective={objective}
                    months={okr.months}
                    viewMode={effectiveMonthView}
                    currentMonth={periods?.month}
                    quarterYear={quarterYear}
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
          onEdit={(review) => {
            const meta = parseReviewMeta(review);
            setEditor({
              kind: "review",
              type: meta.type,
              period: meta.period,
              existing: review
            });
          }}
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
      {editor?.kind === "review" && (
        <ReviewForm
          type={editor.type}
          period={editor.period}
          existing={
            editor.existing ??
            allReviews.find((r) => {
              const m = parseReviewMeta(r);
              return m.type === editor.type && m.period === editor.period;
            })
          }
          previousWeekly={
            allReviews.find((r) => {
              const m = parseReviewMeta(r);
              return m.type === "weekly" && m.period !== editor.period;
            }) ?? null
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

function QuarterSummaryHeader({
  summary,
  latestWeekly,
  onOpenReviews
}: {
  summary: ReturnType<typeof summarizeQuarter>;
  latestWeekly: Entity | null;
  onOpenReviews: () => void;
}) {
  const segments = [
    { label: "on target", count: summary.onTarget, color: "bg-kumo-success/85" },
    { label: "at risk", count: summary.atRisk, color: "bg-kumo-warning/80" },
    { label: "behind", count: summary.behind, color: "bg-kumo-danger/75" },
    {
      label: "unscored",
      count: summary.unscored,
      color: "bg-(--text-color-kumo-subtle)/25 dark:bg-(--text-color-kumo-subtle)/40"
    }
  ].filter((s) => s.count > 0);

  const latestMeta = latestWeekly ? parseReviewMeta(latestWeekly) : null;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5">
        <div className="flex items-baseline gap-2.5">
          <span className="text-2xl font-semibold tabular-nums text-kumo-brand">
            {formatPercent(summary.average)}
          </span>
          <span className="text-xs text-kumo-subtle">
            Average score ·{" "}
            <span className="font-medium text-kumo-default">{summary.scored}</span> of{" "}
            {summary.total} KRs scored
          </span>
        </div>

        {latestMeta && (
          <button
            type="button"
            onClick={onOpenReviews}
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-kumo-link hover:bg-kumo-brand-tint/60"
          >
            <NotebookIcon size={13} />
            {formatReviewShortPeriod(latestMeta.type, latestMeta.period)} review
            <ArrowRightIcon size={11} />
          </button>
        )}
      </div>

      {summary.total > 0 && (
        <div className="space-y-1.5">
          <div
            className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-kumo-tint"
            role="progressbar"
            aria-label="Score distribution"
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
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-kumo-subtle">
            {segments.map(({ label, count, color }) => (
              <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className={`size-1.5 rounded-full ${color}`} />
                <span className="font-medium text-kumo-default">{count}</span> {label}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ObjectiveCard({
  objective,
  months,
  viewMode,
  currentMonth,
  quarterYear,
  project,
  historyFor,
  onToggleHistory,
  onEdit
}: {
  objective: Objective;
  months: string[];
  viewMode: MonthViewMode;
  currentMonth: string | undefined;
  quarterYear: number | undefined;
  project: Project | undefined;
  historyFor: string | null;
  onToggleHistory: (id: string) => void;
  onEdit: (editor: Editor) => void;
}) {
  const closed = objective.status === "done" || objective.status === "rejected";
  const summary = useMemo(() => summarizeKeyResults(objective.keyResults), [objective.keyResults]);

  // Partition KRs for "focus" mode (current month first, open earlier as carry-over, done earlier collapsed).
  const focusBuckets = useMemo(() => {
    if (viewMode !== "focus" || !currentMonth) return null;
    const current: KeyResult[] = [];
    const carryOver: KeyResult[] = [];
    const earlierDone: KeyResult[] = [];
    const upcoming: KeyResult[] = [];
    for (const kr of objective.keyResults) {
      if (kr.status === "rejected") {
        earlierDone.push(kr);
      } else if (kr.month === currentMonth) {
        current.push(kr);
      } else if (kr.month < currentMonth) {
        if (kr.status === "done") earlierDone.push(kr);
        else carryOver.push(kr);
      } else {
        upcoming.push(kr);
      }
    }
    return { current, carryOver, earlierDone, upcoming };
  }, [objective.keyResults, viewMode, currentMonth]);

  const hasCurrentFocus = focusBuckets
    ? focusBuckets.current.length > 0 || focusBuckets.carryOver.length > 0
    : true;

  const [collapsed, setCollapsed] = useState(closed || (viewMode === "focus" && !hasCurrentFocus));
  const [notesOpen, setNotesOpen] = useState(false);
  const [carryOverOpen, setCarryOverOpen] = useState(
    Boolean(focusBuckets && focusBuckets.current.length === 0)
  );
  const [earlierOpen, setEarlierOpen] = useState(false);
  const [upcomingOpen, setUpcomingOpen] = useState(false);

  const hasNotes = Boolean(objective.body.trim());
  const specificMonth = viewMode !== "focus" && viewMode !== "all" ? viewMode : null;

  return (
    <section
      className={cn(
        "overflow-hidden rounded-xl border border-kumo-line bg-kumo-base",
        closed && "opacity-75"
      )}
    >
      <div className="px-5 py-4 space-y-1.5">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            aria-label={collapsed ? "Expand objective" : "Collapse objective"}
            aria-expanded={!collapsed}
            className="-ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
          >
            {collapsed ? <CaretRightIcon size={13} /> : <CaretDownIcon size={13} />}
          </button>

          <span
            className={cn(
              "rounded px-1.5 py-0.5 text-xxs font-semibold tracking-wide",
              objective.tierRank < 10
                ? "bg-kumo-brand-tint text-kumo-link"
                : "bg-kumo-tint text-kumo-subtle"
            )}
          >
            {objective.tier}
          </span>

          {project && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-kumo-subtle">
              <ProjectIcon color={project.color} icon={project.icon} size={11} />
              <ProjectKey project={project} />
            </span>
          )}

          {objective.status !== "open" && (
            <span className="rounded bg-kumo-tint px-1.5 py-0.5 text-xxs text-kumo-subtle">
              {STATUS_LABEL[objective.status as OkrStatus]}
            </span>
          )}

          {collapsed && focusBuckets && !hasCurrentFocus && summary.total > 0 && (
            <span className="hidden text-xxs text-kumo-placeholder sm:inline">
              No {formatShortMonth(currentMonth ?? "")} KRs
            </span>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-3">
            {summary.total > 0 && (
              <div
                className="flex items-center gap-2.5 tabular-nums"
                title={`${summary.scored} of ${summary.total} KRs scored · quarter average`}
              >
                <div className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-kumo-tint sm:block">
                  <div
                    className={`h-full rounded-full ${scoreBarTone(summary.average)}`}
                    style={{ width: `${summary.average ?? 0}%` }}
                  />
                </div>
                <span className={cn("text-sm font-semibold", scoreTextTone(summary.average))}>
                  {formatPercent(summary.average)}
                </span>
                <span className="hidden text-xxs text-kumo-placeholder sm:inline">
                  {summary.scored}/{summary.total}
                </span>
              </div>
            )}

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
                <DropdownMenu.Item onClick={() => onEdit({ kind: "key-result", objective })}>
                  Add key result
                </DropdownMenu.Item>
                <DropdownMenu.Item onClick={() => onEdit({ kind: "objective", objective })}>
                  Edit objective
                </DropdownMenu.Item>
                {hasNotes && (
                  <DropdownMenu.Item onClick={() => setNotesOpen((v) => !v)}>
                    {notesOpen ? "Hide notes" : "Show notes"}
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item onClick={() => onToggleHistory(objective.id)}>
                  {historyFor === objective.id ? "Hide history" : "Change history"}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        </div>

        <div className="flex items-baseline gap-2 pl-7">
          <h2 className="text-base font-semibold leading-snug text-kumo-default wrap-anywhere">
            {objective.title}
          </h2>
          {hasNotes && (
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              aria-label={notesOpen ? "Hide objective notes" : "Show objective notes"}
              title={notesOpen ? "Hide notes" : "Show notes"}
              className={cn(
                "inline-flex shrink-0 items-center rounded p-1 transition-colors",
                notesOpen
                  ? "bg-kumo-brand-tint text-kumo-link"
                  : "text-kumo-placeholder hover:bg-kumo-tint hover:text-kumo-default"
              )}
            >
              <FileTextIcon size={13} />
            </button>
          )}
        </div>

        {hasNotes && notesOpen && (
          <div className="pl-7 pt-1">
            <div className="rounded-lg border border-kumo-hairline bg-kumo-canvas/70 px-3.5 py-2.5">
              <Markdown>{objective.body}</Markdown>
            </div>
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
            <div className="flex items-center justify-between px-5 py-3 text-xs text-kumo-placeholder">
              <span>No key results yet.</span>
              <button
                type="button"
                className="font-medium text-kumo-brand hover:underline"
                onClick={() => onEdit({ kind: "key-result", objective })}
              >
                + Add key result
              </button>
            </div>
          ) : focusBuckets ? (
            <div>
              {focusBuckets.current.length > 0 && (
                <div className="divide-y divide-kumo-hairline">
                  {focusBuckets.current.map((kr) => (
                    <KeyResultRow
                      key={kr.id}
                      keyResult={kr}
                      quarterYear={quarterYear}
                      showHistory={historyFor === kr.id}
                      onToggleHistory={() => onToggleHistory(kr.id)}
                      onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
                    />
                  ))}
                </div>
              )}

              {focusBuckets.carryOver.length > 0 && (
                <div className={focusBuckets.current.length > 0 ? "border-t border-kumo-hairline" : undefined}>
                  <button
                    type="button"
                    onClick={() => setCarryOverOpen((v) => !v)}
                    aria-expanded={carryOverOpen}
                    className="flex w-full items-center gap-1.5 px-5 py-2 text-xs text-kumo-warning hover:bg-kumo-tint/40"
                  >
                    {carryOverOpen ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
                    <span className="font-medium">
                      Carry-over · {focusBuckets.carryOver.length} open
                    </span>
                    <span className="text-kumo-placeholder">from earlier months</span>
                  </button>
                  {carryOverOpen && (
                    <div className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
                      {focusBuckets.carryOver.map((kr) => (
                        <KeyResultRow
                          key={kr.id}
                          keyResult={kr}
                          quarterYear={quarterYear}
                          showMonthBadge
                          showHistory={historyFor === kr.id}
                          onToggleHistory={() => onToggleHistory(kr.id)}
                          onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {focusBuckets.upcoming.length > 0 && (
                <div className="border-t border-kumo-hairline">
                  <button
                    type="button"
                    onClick={() => setUpcomingOpen((v) => !v)}
                    aria-expanded={upcomingOpen}
                    className="flex w-full items-center gap-1.5 px-5 py-2 text-xs text-kumo-subtle hover:bg-kumo-tint/40 hover:text-kumo-default"
                  >
                    {upcomingOpen ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
                    Upcoming · {focusBuckets.upcoming.length}{" "}
                    {focusBuckets.upcoming.length === 1 ? "KR" : "KRs"}
                  </button>
                  {upcomingOpen && (
                    <div className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
                      {focusBuckets.upcoming.map((kr) => (
                        <KeyResultRow
                          key={kr.id}
                          keyResult={kr}
                          quarterYear={quarterYear}
                          showMonthBadge
                          showHistory={historyFor === kr.id}
                          onToggleHistory={() => onToggleHistory(kr.id)}
                          onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {focusBuckets.earlierDone.length > 0 && (
                <div className="border-t border-kumo-hairline">
                  <button
                    type="button"
                    onClick={() => setEarlierOpen((v) => !v)}
                    aria-expanded={earlierOpen}
                    className="flex w-full items-center gap-1.5 px-5 py-2 text-xs text-kumo-subtle hover:bg-kumo-tint/40 hover:text-kumo-default"
                  >
                    {earlierOpen ? <CaretDownIcon size={12} /> : <CaretRightIcon size={12} />}
                    Earlier months · {focusBuckets.earlierDone.length}{" "}
                    {focusBuckets.earlierDone.length === 1 ? "KR" : "KRs"}
                  </button>
                  {earlierOpen && (
                    <div className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
                      {focusBuckets.earlierDone.map((kr) => (
                        <KeyResultRow
                          key={kr.id}
                          keyResult={kr}
                          quarterYear={quarterYear}
                          showMonthBadge
                          showHistory={historyFor === kr.id}
                          onToggleHistory={() => onToggleHistory(kr.id)}
                          onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            (specificMonth ? [specificMonth] : months).map((month) => {
              const krs = objective.keyResults.filter((kr) => kr.month === month);
              if (!krs.length) return null;
              return (
                <div key={month}>
                  {!specificMonth && (
                    <div className="flex items-center gap-2 bg-kumo-tint/30 px-5 py-1 text-xxs font-medium uppercase tracking-wide text-kumo-placeholder">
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
                        quarterYear={quarterYear}
                        showHistory={historyFor === kr.id}
                        onToggleHistory={() => onToggleHistory(kr.id)}
                        onEdit={() => onEdit({ kind: "key-result", objective, keyResult: kr })}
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

function KrStatusIcon({ status }: { status: string }) {
  if (status === "done") {
    return <CheckCircleIcon size={15} weight="fill" className="mt-0.5 shrink-0 text-kumo-success/80" />;
  }
  if (status === "in_progress") {
    return <CircleHalfIcon size={15} weight="fill" className="mt-0.5 shrink-0 text-kumo-brand" />;
  }
  if (status === "rejected") {
    return <ProhibitIcon size={15} className="mt-0.5 shrink-0 text-kumo-placeholder" />;
  }
  return <CircleIcon size={15} className="mt-0.5 shrink-0 text-kumo-placeholder" />;
}

function KeyResultRow({
  keyResult,
  quarterYear,
  showMonthBadge = false,
  showHistory,
  onToggleHistory,
  onEdit
}: {
  keyResult: KeyResult;
  quarterYear: number | undefined;
  showMonthBadge?: boolean;
  showHistory: boolean;
  onToggleHistory: () => void;
  onEdit: () => void;
}) {
  const drawer = useDrawer();
  const [expanded, setExpanded] = useState(false);
  const done = keyResult.status === "done";
  const dropped = keyResult.status === "rejected";
  const pct = normalizePercent(keyResult.score);
  const refs = keyResult.refs ?? [];
  const hasNotes = Boolean(keyResult.body.trim());
  const hasDetails = hasNotes || refs.length > 0 || (keyResult.title?.length ?? 0) > 85;

  return (
    <div className="group px-5 py-2.5 transition-colors hover:bg-kumo-tint/25">
      <div className="flex items-start gap-3">
        <KrStatusIcon status={keyResult.status} />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <button
              type="button"
              onClick={() => hasDetails && setExpanded((v) => !v)}
              className={cn(
                "min-w-0 text-left text-sm leading-snug wrap-anywhere",
                hasDetails ? "cursor-pointer" : "cursor-default",
                !expanded && "line-clamp-2",
                done
                  ? "text-kumo-subtle"
                  : dropped
                    ? "text-kumo-placeholder line-through"
                    : "text-kumo-default"
              )}
            >
              {keyResult.title}
            </button>

            {showMonthBadge && (
              <span className="shrink-0 rounded bg-kumo-tint px-1.5 py-0.5 text-xxs text-kumo-subtle">
                {formatShortMonth(keyResult.month)}
              </span>
            )}

            {refs.length > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="shrink-0 rounded bg-kumo-tint/80 px-1.5 py-0.5 text-xxs font-medium text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
              >
                {refs.length} {refs.length === 1 ? "task" : "tasks"}
              </button>
            )}

            {hasNotes && !expanded && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                aria-label="Notes"
                className="shrink-0 rounded px-1.5 py-0.5 text-xxs text-kumo-placeholder hover:bg-kumo-tint hover:text-kumo-default"
              >
                Notes
              </button>
            )}
          </div>

          {expanded && (
            <div className="mt-2 space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-xxs text-kumo-placeholder">
                {keyResult.key && <span className="font-mono">{keyResult.key}</span>}
                <span>{formatMonth(keyResult.month)}</span>
                {keyResult.status !== "open" && (
                  <span>· {STATUS_LABEL[keyResult.status as OkrStatus]}</span>
                )}
              </div>

              {refs.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {refs.map((ref) => (
                    <EntityRefChip key={ref.id} entityRef={ref} onOpen={drawer.open} />
                  ))}
                </div>
              )}

              {hasNotes && (
                <div className="rounded-lg border border-kumo-hairline bg-kumo-canvas/70 px-3 py-2">
                  <Markdown>{keyResult.body}</Markdown>
                </div>
              )}
            </div>
          )}

          {showHistory && <History entityId={keyResult.id} />}
        </div>

        <div className="flex shrink-0 items-center gap-3 pt-0.5">
          {keyResult.dueAt && (
            <span className="hidden w-14 text-right text-xs tabular-nums text-kumo-subtle sm:inline">
              {formatShortDate(keyResult.dueAt, quarterYear)}
            </span>
          )}

          <ScorePopover keyResult={keyResult} pct={pct} />

          <DropdownMenu>
            <DropdownMenu.Trigger
              render={
                <Button
                  size="sm"
                  shape="square"
                  variant="ghost"
                  icon={<DotsThreeIcon size={16} />}
                  aria-label="Key result options"
                  className="sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100"
                />
              }
            />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item onClick={onEdit}>Edit key result</DropdownMenu.Item>
              {hasDetails && (
                <DropdownMenu.Item onClick={() => setExpanded((v) => !v)}>
                  {expanded ? "Hide details" : "Show details"}
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item onClick={onToggleHistory}>
                {showHistory ? "Hide history" : "Change history"}
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}

function ScorePopover({ keyResult, pct }: { keyResult: KeyResult; pct: number | null }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string>(pct === null ? "" : String(pct));
  const [note, setNote] = useState("");

  useEffect(() => {
    if (open) {
      setDraft(pct === null ? "" : String(pct));
      setNote("");
    }
  }, [open, pct]);

  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid =
    parsed === null || (Number.isInteger(parsed) && parsed >= 0 && parsed <= 100);

  const save = useOkrMutation((nextScore: number | null) =>
    api.scoreKeyResult(keyResult.id, {
      score: nextScore,
      ...(note.trim() ? { note: note.trim() } : {})
    })
  );

  const commit = async (nextScore: number | null) => {
    await save.mutateAsync(nextScore);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          title="Score this key result (0–100%)"
          className="inline-flex items-center gap-2 rounded-md px-1.5 py-0.5 transition-colors hover:bg-kumo-tint"
        >
          <span className="hidden h-1 w-14 overflow-hidden rounded-full bg-kumo-tint sm:inline-block">
            <span
              className={`block h-full rounded-full ${scoreBarTone(pct)}`}
              style={{ width: `${pct ?? 0}%` }}
            />
          </span>
          <span className={cn("w-9 text-right font-mono text-xs font-medium tabular-nums", scoreTextTone(pct))}>
            {formatPercent(pct)}
          </span>
        </button>
      </Popover.Trigger>

      <Popover.Content align="end" sideOffset={6} className="w-72 p-4">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && !save.isPending) void commit(parsed);
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-kumo-subtle">
              Score key result
            </span>
            <div className="flex items-center gap-1">
              <input
                aria-label="Score percentage"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                step={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="—"
                className="w-14 rounded border border-kumo-line bg-kumo-canvas px-2 py-0.5 text-center font-mono text-sm font-semibold tabular-nums text-kumo-default [appearance:textfield] focus:border-kumo-brand focus:outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <span className="text-xs text-kumo-subtle">%</span>
            </div>
          </div>

          <input
            aria-label="Score slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={parsed ?? 0}
            onChange={(e) => setDraft(e.target.value)}
            className="w-full accent-(--color-kumo-brand)"
          />

          <div className="grid grid-cols-5 gap-1">
            {SCORE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setDraft(String(preset))}
                className={cn(
                  "rounded py-1 font-mono text-xxs font-medium tabular-nums transition-colors",
                  parsed === preset
                    ? "bg-kumo-brand-tint text-kumo-link"
                    : "bg-kumo-tint/70 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
                )}
              >
                {preset}%
              </button>
            ))}
          </div>

          <div className={cn("text-xxs font-medium", scoreTextTone(parsed))}>
            {scoreStatusLabel(parsed)} · Target ≥ 70%
          </div>

          <Input
            aria-label="Score note"
            placeholder="Short rationale (optional)…"
            maxLength={OKR_LIMITS.scoreNote}
            className="w-full"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />

          <div className="flex items-center justify-between pt-1">
            {pct !== null ? (
              <button
                type="button"
                disabled={save.isPending}
                onClick={() => void commit(null)}
                className="text-xs text-kumo-subtle hover:text-kumo-danger"
              >
                Clear score
              </button>
            ) : (
              <span />
            )}
            <Button type="submit" size="sm" variant="primary" disabled={!valid || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
          {save.error != null && (
            <div className="text-xs text-kumo-danger">{(save.error as Error).message}</div>
          )}
        </form>
      </Popover.Content>
    </Popover>
  );
}

function EntityRefChip({
  entityRef,
  onOpen
}: {
  entityRef: EntityRef;
  onOpen: (id: string) => void;
}) {
  const done = entityRef.status === "done" || entityRef.status === "rejected";
  const refText = entityRef.ref ?? "";
  const isPathRef = !refText || refText.includes("/");
  const label = isPathRef ? entityRef.title : refText;
  return (
    <button
      type="button"
      title={refText ? `${refText} · ${entityRef.title}` : entityRef.title}
      onClick={() => onOpen(entityRef.id)}
      className={cn(
        "inline-flex max-w-52 items-center gap-1 rounded border border-kumo-line bg-kumo-canvas px-2 py-0.5 text-xxs transition-colors hover:border-kumo-brand/50 hover:bg-kumo-brand-tint/40",
        done ? "text-kumo-subtle line-through" : "text-kumo-link"
      )}
    >
      <span className={isPathRef ? "truncate" : "font-mono font-medium"}>
        {label}
      </span>
    </button>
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
  const [legacyExpanded, setLegacyExpanded] = useState(false);

  const counts = useMemo(
    () => ({
      all: reviews.length,
      weekly: reviews.filter((r) => parseReviewMeta(r).type === "weekly").length,
      monthly: reviews.filter((r) => parseReviewMeta(r).type === "monthly").length
    }),
    [reviews]
  );

  const filtered = useMemo(
    () => (filter === "all" ? reviews : reviews.filter((r) => parseReviewMeta(r).type === filter)),
    [reviews, filter]
  );

  const groupedByMonth = useMemo(() => {
    const groups: Array<{ month: string; items: Entity[] }> = [];
    const byMonth = new Map<string, Entity[]>();
    for (const review of filtered) {
      const meta = parseReviewMeta(review);
      const bucket = reviewMonthBucket(meta.type, meta.period);
      let list = byMonth.get(bucket);
      if (!list) {
        list = [];
        byMonth.set(bucket, list);
        groups.push({ month: bucket, items: list });
      }
      list.push(review);
    }
    return groups;
  }, [filtered]);

  const selected = useMemo(() => {
    if (!filtered.length) return null;
    if (selectedId) {
      const match = filtered.find((r) => r.id === selectedId);
      if (match) return match;
    }
    return isMobile ? null : filtered[0]!;
  }, [filtered, selectedId, isMobile]);

  useEffect(() => {
    setLegacyExpanded(false);
  }, [selected?.id]);

  if (isLoading) {
    return <div className="page-frame max-w-4xl text-sm text-kumo-subtle">Loading reviews…</div>;
  }

  if (reviews.length === 0) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        <div className="page-frame max-w-4xl">
          <div className="rounded-xl border border-dashed border-kumo-line bg-kumo-base p-10 text-center space-y-2">
            <div className="text-sm font-medium text-kumo-default">
              No reviews for {quarter ? formatQuarter(quarter) : "this quarter"} yet
            </div>
            <p className="text-xs text-kumo-subtle">
              Record a concise weekly scorecard (outcomes, Top 5, blockers, decisions) or a monthly check.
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
  const selectedMeta = selected ? parseReviewMeta(selected) : null;
  const isStructured = selectedMeta ? selectedMeta.schemaVersion >= 2 : false;

  return (
    <div className="flex min-h-0 flex-1">
      {showList && (
        <aside
          aria-label="Reviews list"
          className="flex w-full shrink-0 flex-col border-r border-kumo-line bg-kumo-base md:w-64"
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

          <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
            {groupedByMonth.length === 0 ? (
              <div className="p-4 text-xs text-kumo-placeholder">No matching reviews.</div>
            ) : (
              groupedByMonth.map(({ month, items }) => (
                <div key={month}>
                  <div className="bg-kumo-tint/30 px-3.5 py-1.5 text-xxs font-semibold uppercase tracking-wide text-kumo-placeholder">
                    {month}
                  </div>
                  <div className="divide-y divide-kumo-hairline">
                    {items.map((review) => {
                      const meta = parseReviewMeta(review);
                      const active = selected?.id === review.id;
                      const range = meta.type === "weekly" ? formatIsoWeekRange(meta.period) : "";
                      const subtitle = reviewListSubline(meta);
                      return (
                        <button
                          key={review.id}
                          type="button"
                          onClick={() => setSelectedId(review.id)}
                          aria-current={active ? "true" : undefined}
                          className={cn(
                            "w-full px-3.5 py-2.5 text-left transition-colors",
                            active ? "bg-kumo-brand-tint/70" : "hover:bg-kumo-tint/50"
                          )}
                        >
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={cn(
                                "text-sm font-semibold tabular-nums",
                                active ? "text-kumo-link" : "text-kumo-default"
                              )}
                            >
                              {formatReviewShortPeriod(meta.type, meta.period)}
                            </span>
                            {range && (
                              <span className="text-xxs tabular-nums text-kumo-placeholder">
                                {range}
                              </span>
                            )}
                          </div>
                          {subtitle && (
                            <div className="mt-0.5 truncate text-xxs text-kumo-subtle">
                              {subtitle}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      {showDetail && (
        <div className="min-w-0 flex-1 overflow-y-auto scrollbar-thin">
          {selected && selectedMeta ? (
            <div className="mx-auto max-w-3xl space-y-6 px-4 py-5 sm:px-8 sm:py-7">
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

              <div className="flex items-baseline justify-between gap-3 border-b border-kumo-hairline pb-4">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 className="text-xl font-semibold text-kumo-default">
                    {formatReviewHeading(selectedMeta.type, selectedMeta.period)}
                  </h2>
                  {selectedMeta.type === "weekly" && (
                    <span className="text-xs tabular-nums text-kumo-subtle">
                      {formatIsoWeekRange(selectedMeta.period)}
                    </span>
                  )}
                </div>

                <Button
                  size="sm"
                  icon={<PencilSimpleIcon size={14} />}
                  onClick={() => onEdit(selected)}
                >
                  Edit
                </Button>
              </div>

              {selectedMeta.summary && (
                <p className="text-base font-medium leading-relaxed text-kumo-default">
                  {selectedMeta.summary}
                </p>
              )}

              {selectedMeta.outcomes.length > 0 && (
                <OutcomesCard
                  outcomePeriod={selectedMeta.outcomePeriod}
                  outcomes={selectedMeta.outcomes}
                  refsById={selected.refs}
                  onOpenRef={drawer.open}
                />
              )}

              {selectedMeta.top5.length > 0 && (
                <section className="rounded-xl border border-kumo-line bg-kumo-base p-5 space-y-3">
                  <h3 className="text-xxs font-semibold uppercase tracking-wide text-kumo-placeholder">
                    {selectedMeta.type === "weekly"
                      ? `This week · ${formatReviewShortPeriod("weekly", selectedMeta.period)}`
                      : "Top focus"}
                  </h3>
                  <ol className="divide-y divide-kumo-hairline">
                    {selectedMeta.top5.map((item, i) => (
                      <Top5ItemRow
                        key={`${selected.id}-${i}`}
                        index={i + 1}
                        item={item}
                        refsById={selected.refs}
                        onOpenRef={drawer.open}
                      />
                    ))}
                  </ol>
                </section>
              )}

              {(selectedMeta.blockers.length > 0 || selectedMeta.decisions.length > 0) && (
                <div className="grid gap-4 sm:grid-cols-2">
                  {selectedMeta.blockers.length > 0 && (
                    <section className="rounded-xl border border-kumo-line bg-kumo-base p-4 space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xxs font-semibold uppercase tracking-wide text-kumo-warning">
                        <WarningCircleIcon size={13} />
                        Blockers
                      </h3>
                      <ul className="space-y-1.5 text-sm text-kumo-default">
                        {selectedMeta.blockers.map((b, i) => (
                          <li key={i} className="leading-snug wrap-anywhere">
                            {b}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}

                  {selectedMeta.decisions.length > 0 && (
                    <section className="rounded-xl border border-kumo-line bg-kumo-base p-4 space-y-2">
                      <h3 className="text-xxs font-semibold uppercase tracking-wide text-kumo-placeholder">
                        Decisions
                      </h3>
                      <ul className="space-y-1.5 text-sm text-kumo-default">
                        {selectedMeta.decisions.map((d, i) => (
                          <li key={i} className="leading-snug wrap-anywhere">
                            {d}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </div>
              )}

              {!isStructured && selected.body.trim() && (
                <section className="rounded-xl border border-kumo-line bg-kumo-base p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xxs font-semibold uppercase tracking-wide text-kumo-placeholder">
                      Legacy review notes
                    </span>
                    <button
                      type="button"
                      onClick={() => setLegacyExpanded((v) => !v)}
                      className="text-xs font-medium text-kumo-link hover:underline"
                    >
                      {legacyExpanded ? "Collapse" : "Show full review"}
                    </button>
                  </div>
                  {legacyExpanded ? (
                    <Markdown prose>{selected.body}</Markdown>
                  ) : (
                    <p className="text-sm leading-relaxed text-kumo-subtle">
                      {excerptMarkdown(selected.body.split(/\n\s*\n/)[0] ?? selected.body, 160)}
                    </p>
                  )}
                </section>
              )}
            </div>
          ) : (
            <div className="p-8 text-center text-sm text-kumo-subtle">Select a review to read.</div>
          )}
        </div>
      )}
    </div>
  );
}

function reviewListSubline(meta: ParsedReviewMeta): string {
  if (meta.outcomes.length > 0) {
    const hit = meta.outcomes.filter((o) => o.status === "hit").length;
    const partial = meta.outcomes.filter((o) => o.status === "partial").length;
    const missed = meta.outcomes.filter((o) => o.status === "missed").length;
    return [
      hit ? `${hit} hit` : "",
      partial ? `${partial} partial` : "",
      missed ? `${missed} missed` : ""
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (meta.top5.length > 0) return `${meta.top5.length} focus items`;
  if (meta.summary) return meta.summary;
  return "";
}

function OutcomesCard({
  outcomePeriod,
  outcomes,
  refsById,
  onOpenRef
}: {
  outcomePeriod: string | null;
  outcomes: ReviewOutcomeItem[];
  refsById: Record<string, EntityRef> | undefined;
  onOpenRef: (id: string) => void;
}) {
  const hit = outcomes.filter((o) => o.status === "hit").length;
  const partial = outcomes.filter((o) => o.status === "partial").length;
  const missed = outcomes.filter((o) => o.status === "missed").length;
  const total = outcomes.length;
  const segments = [
    { label: "Hit", count: hit, color: "bg-kumo-success/85", text: "text-kumo-success" },
    { label: "Partial", count: partial, color: "bg-kumo-warning/80", text: "text-kumo-warning" },
    { label: "Missed", count: missed, color: "bg-kumo-danger/75", text: "text-kumo-danger" }
  ].filter((s) => s.count > 0);

  return (
    <section className="rounded-xl border border-kumo-line bg-kumo-base p-5 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xxs font-semibold uppercase tracking-wide text-kumo-placeholder">
          {outcomePeriod
            ? `Outcomes · ${formatReviewShortPeriod(outcomePeriod.includes("-W") ? "weekly" : "monthly", outcomePeriod)}`
            : "Outcomes"}
        </h3>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums">
          {segments.map((s) => (
            <span key={s.label} className={cn("font-medium", s.text)}>
              {s.count} {s.label}
            </span>
          ))}
        </div>
      </div>

      <div className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-kumo-tint">
        {segments.map((s) => (
          <span
            key={s.label}
            className={s.color}
            style={{ width: `${(s.count / total) * 100}%` }}
            title={`${s.count} ${s.label}`}
          />
        ))}
      </div>

      <ul className="divide-y divide-kumo-hairline">
        {outcomes.map((item, i) => (
          <OutcomeRow key={i} item={item} refsById={refsById} onOpenRef={onOpenRef} />
        ))}
      </ul>
    </section>
  );
}

function OutcomeRow({
  item,
  refsById,
  onOpenRef
}: {
  item: ReviewOutcomeItem;
  refsById: Record<string, EntityRef> | undefined;
  onOpenRef: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const resolved = useMemo(() => {
    if (!item.refIds?.length || !refsById) return [];
    return item.refIds.map((id) => refsById[id]).filter((r): r is EntityRef => Boolean(r));
  }, [item.refIds, refsById]);
  const hasDetail = Boolean(item.note?.trim()) || resolved.length > 0;

  const tone =
    item.status === "hit"
      ? { icon: <CheckCircleIcon size={15} weight="fill" className="text-kumo-success" />, label: "Hit", cls: "text-kumo-success" }
      : item.status === "partial"
        ? { icon: <CircleHalfIcon size={15} weight="fill" className="text-kumo-warning" />, label: "Partial", cls: "text-kumo-warning" }
        : { icon: <CircleIcon size={15} className="text-kumo-danger" />, label: "Missed", cls: "text-kumo-danger" };

  return (
    <li className="py-2.5 first:pt-1 last:pb-0">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{tone.icon}</span>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => hasDetail && setOpen((v) => !v)}
            className={cn(
              "text-left text-sm leading-snug text-kumo-default wrap-anywhere",
              hasDetail ? "cursor-pointer hover:text-kumo-link" : "cursor-default"
            )}
          >
            {item.title}
          </button>
          {open && hasDetail && (
            <div className="mt-1.5 space-y-1.5">
              {item.note && <p className="text-xs text-kumo-subtle">{item.note}</p>}
              {resolved.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {resolved.map((ref) => (
                    <EntityRefChip key={ref.id} entityRef={ref} onOpen={onOpenRef} />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        <span className={cn("shrink-0 text-xs font-medium", tone.cls)}>{tone.label}</span>
      </div>
    </li>
  );
}

function Top5ItemRow({
  index,
  item,
  refsById,
  onOpenRef
}: {
  index: number;
  item: ReviewTopItem;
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
    <li className="py-2.5 first:pt-1 last:pb-0">
      <div className="flex items-start gap-3 text-sm">
        <span className="mt-0.5 w-5 shrink-0 font-mono text-xs tabular-nums text-kumo-placeholder">
          {String(index).padStart(2, "0")}
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex items-start justify-between gap-3">
            <span className="leading-snug text-kumo-default wrap-anywhere">{item.title}</span>
            {resolved.length > 0 && (
              <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-xxs font-medium transition-colors",
                  open
                    ? "bg-kumo-brand-tint text-kumo-link"
                    : "text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
                )}
              >
                {resolved.length} {resolved.length === 1 ? "task" : "tasks"}
                {open ? <CaretDownIcon size={11} /> : <CaretRightIcon size={11} />}
              </button>
            )}
          </div>
          {open && resolved.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {resolved.map((ref) => (
                <EntityRefChip key={ref.id} entityRef={ref} onOpen={onOpenRef} />
              ))}
            </div>
          )}
        </div>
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
          ...(title.trim() !== (objective.title ?? "") ? { title: title.trim() } : {}),
          ...(body !== objective.body ? { body } : {}),
          ...(tier.trim() !== objective.tier ? { tier: tier.trim() } : {}),
          status,
          ...(reason.trim() ? { reason: reason.trim() } : {})
        })
      : api.createObjective({ projectId, quarter, title: title.trim(), body, tier: tier.trim() })
  );
  const titleOver = title.trim().length > OKR_LIMITS.objectiveTitle && title.trim() !== (objective?.title ?? "");
  const bodyOver = body.trim().length > OKR_LIMITS.objectiveBody && body !== (objective?.body ?? "");
  const valid = title.trim() && tier.trim() && (objective || projectId) && !titleOver && !bodyOver;

  return (
    <FormDialog
      title={objective ? `Edit objective${objective.key ? ` · ${objective.key}` : ""}` : `New objective · ${formatQuarter(quarter)}`}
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
        label={`Objective (${title.trim().length}/${OKR_LIMITS.objectiveTitle})`}
        description="One crisp outcome sentence."
        className="w-full"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        autoFocus
      />
      <InputArea
        label={`Notes (${body.trim().length}/${OKR_LIMITS.objectiveBody})`}
        placeholder="Optional scope or guardrails (detailed plans live in tasks)."
        className="h-20 w-full resize-y py-1.5 text-sm"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {objective && (
        <>
          <StatusSelect value={status} onChange={setStatus} />
          <Input
            label="Reason for the change"
            maxLength={OKR_LIMITS.reason}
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
  const [refsText, setRefsText] = useState(
    (keyResult?.refs ?? []).map((r) => (r.ref.includes("/") ? r.id.slice(0, 8) : r.ref)).join(", ")
  );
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

  const save = useOkrMutation(async () => {
    const refIds = refsText.trim() ? await parseRefs(refsText) : [];
    return keyResult
      ? api.updateKeyResult(keyResult.id, {
          ...(title.trim() !== (keyResult.title ?? "") ? { title: title.trim() } : {}),
          ...(body !== keyResult.body ? { body } : {}),
          ...(month !== keyResult.month ? { month } : {}),
          ...((keyResult.dueAt?.slice(0, 10) ?? "") !== due ? { dueAt } : {}),
          refIds,
          status,
          ...(reason.trim() ? { reason: reason.trim() } : {})
        })
      : api.createKeyResult({
          objectiveId: objective.id,
          title: title.trim(),
          body,
          month,
          dueAt,
          refIds
        });
  });

  const titleOver = title.trim().length > OKR_LIMITS.krTitle && title.trim() !== (keyResult?.title ?? "");
  const bodyOver = body.trim().length > OKR_LIMITS.krBody && body !== (keyResult?.body ?? "");

  return (
    <FormDialog
      title={keyResult ? `Edit key result${keyResult.key ? ` · ${keyResult.key}` : ""}` : `New key result · ${objective.title}`}
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={Boolean(title.trim()) && !needsReason && !titleOver && !bodyOver && !save.isPending}
      pending={save.isPending}
      error={save.error}
    >
      <Input
        label={`Key result (${title.trim().length}/${OKR_LIMITS.krTitle})`}
        description="Single-line measurable outcome. Put task IDs in Linked tasks below."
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
      <Input
        label="Linked tasks"
        placeholder="BOT-42, BOT-55"
        className="w-full font-mono text-xs"
        value={refsText}
        onChange={(e) => setRefsText(e.target.value)}
      />
      <InputArea
        label={`Criteria (${body.trim().length}/${OKR_LIMITS.krBody})`}
        placeholder="Optional acceptance criteria; log progress in tasks or score notes."
        className="h-16 w-full resize-y py-1.5 text-sm"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {keyResult && (
        <>
          <StatusSelect value={status} onChange={setStatus} />
          <Input
            label={planChanged ? "Reason for the change (required)" : "Reason for the change"}
            maxLength={OKR_LIMITS.reason}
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

function ReviewForm({
  type,
  period,
  existing,
  previousWeekly,
  onClose
}: {
  type: ReviewType;
  period: string;
  existing?: Entity;
  previousWeekly: Entity | null;
  onClose: () => void;
}) {
  const existingMeta = existing ? parseReviewMeta(existing) : null;
  const prevMeta = previousWeekly ? parseReviewMeta(previousWeekly) : null;
  const [reviewType, setReviewType] = useState<ReviewType>(type);
  const { data: periods } = useOkrCurrent();
  const [dates, setDates] = useState<Partial<Record<ReviewType, string>>>({ [type]: period });
  const reviewPeriod =
    dates[reviewType] ?? (reviewType === "weekly" ? periods?.week : periods?.month) ?? "";

  const [summary, setSummary] = useState(existingMeta?.summary ?? "");
  const [outcomes, setOutcomes] = useState<
    Array<{ title: string; status: OutcomeStatus; note: string; refs: string }>
  >(() => {
    if (existingMeta?.outcomes.length) {
      return existingMeta.outcomes.map((o) => ({
        title: o.title,
        status: o.status,
        note: o.note ?? "",
        refs: (o.refIds ?? [])
          .map((id) => existing?.refs?.[id]?.ref ?? id.slice(0, 8))
          .join(", ")
      }));
    }
    // Pre-fill weekly review outcomes from last week's Top 5 for seamless weekly cadence.
    if (!existing && type === "weekly" && prevMeta?.top5.length) {
      return prevMeta.top5.map((t) => ({
        title: t.title.slice(0, OKR_LIMITS.reviewItemTitle),
        status: "hit" as OutcomeStatus,
        note: "",
        refs: (t.refIds ?? [])
          .map((id) => previousWeekly?.refs?.[id]?.ref ?? id.slice(0, 8))
          .join(", ")
      }));
    }
    return [];
  });

  const [top5, setTop5] = useState<Array<{ title: string; refs: string }>>(() => {
    const src = existingMeta?.top5 ?? [];
    const base = src.map((t) => ({
      title: t.title,
      refs: (t.refIds ?? [])
        .map((id) => existing?.refs?.[id]?.ref ?? id.slice(0, 8))
        .join(", ")
    }));
    return base.length ? base : [{ title: "", refs: "" }];
  });

  const [blockers, setBlockers] = useState<string[]>(existingMeta?.blockers ?? []);
  const [decisions, setDecisions] = useState<string[]>(existingMeta?.decisions ?? []);

  const totalChars =
    summary.trim().length +
    outcomes.reduce((n, o) => n + o.title.trim().length + o.note.trim().length, 0) +
    (reviewType === "weekly" ? top5.reduce((n, t) => n + t.title.trim().length, 0) : 0) +
    blockers.reduce((n, b) => n + b.trim().length, 0) +
    decisions.reduce((n, d) => n + d.trim().length, 0);

  const save = useOkrMutation(async () => {
    const cleanOutcomes: ReviewOutcomeItem[] = [];
    for (const o of outcomes) {
      if (!o.title.trim()) continue;
      cleanOutcomes.push({
        title: o.title.trim(),
        status: o.status,
        ...(o.note.trim() ? { note: o.note.trim() } : {}),
        refIds: o.refs.trim() ? await parseRefs(o.refs) : []
      });
    }
    const cleanTop5: ReviewTopItem[] = [];
    if (reviewType === "weekly") {
      for (const item of top5) {
        if (!item.title.trim()) continue;
        cleanTop5.push({
          title: item.title.trim(),
          refIds: item.refs.trim() ? await parseRefs(item.refs) : []
        });
      }
    }
    return api.recordReview({
      type: reviewType,
      period: reviewPeriod.trim(),
      ...(summary.trim() ? { summary: summary.trim() } : {}),
      outcomes: cleanOutcomes,
      top5: cleanTop5,
      blockers: blockers.map((b) => b.trim()).filter(Boolean),
      decisions: decisions.map((d) => d.trim()).filter(Boolean)
    });
  });

  const canSubmit =
    Boolean(reviewPeriod.trim()) &&
    totalChars > 0 &&
    totalChars <= OKR_LIMITS.reviewTotalChars &&
    !save.isPending;

  return (
    <FormDialog
      title={reviewType === "weekly" ? "Weekly review" : "Monthly check"}
      width="sm:w-2xl"
      onClose={onClose}
      onSubmit={async () => {
        await save.mutateAsync(undefined);
        onClose();
      }}
      canSubmit={canSubmit}
      pending={save.isPending}
      error={save.error}
    >
      <div className="flex items-center justify-between text-xs text-kumo-subtle">
        <span>Keep reviews scannable; link tasks or notes for details.</span>
        <span
          className={cn(
            "font-mono tabular-nums",
            totalChars > OKR_LIMITS.reviewTotalChars ? "text-kumo-danger font-semibold" : ""
          )}
        >
          {totalChars}/{OKR_LIMITS.reviewTotalChars} chars
        </span>
      </div>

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

      <Input
        label={`Summary (${summary.trim().length}/${OKR_LIMITS.reviewSummary})`}
        placeholder="One-sentence headline takeaway for this period…"
        maxLength={OKR_LIMITS.reviewSummary}
        className="w-full"
        value={summary}
        onChange={(e) => setSummary(e.target.value)}
      />

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
            {reviewType === "weekly" ? "Last week outcomes" : "Key outcomes"}
          </span>
          {outcomes.length < OKR_LIMITS.reviewOutcomes && (
            <button
              type="button"
              onClick={() =>
                setOutcomes([...outcomes, { title: "", status: "hit", note: "", refs: "" }])
              }
              className="text-xs font-medium text-kumo-link hover:underline"
            >
              + Add outcome
            </button>
          )}
        </div>
        {outcomes.map((o, i) => (
          <div
            key={i}
            className="space-y-1.5 rounded-lg border border-kumo-hairline bg-kumo-canvas/50 p-2.5"
          >
            <div className="flex items-center gap-2">
              <Input
                aria-label={`Outcome ${i + 1}`}
                placeholder="Outcome title (<= 80 chars)"
                maxLength={OKR_LIMITS.reviewItemTitle}
                className="flex-1"
                value={o.title}
                onChange={(e) =>
                  setOutcomes(outcomes.map((it, j) => (j === i ? { ...it, title: e.target.value } : it)))
                }
              />
              <div className="flex shrink-0 gap-1">
                {(["hit", "partial", "missed"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() =>
                      setOutcomes(outcomes.map((it, j) => (j === i ? { ...it, status: st } : it)))
                    }
                    className={cn(
                      "rounded px-2 py-1 text-xxs font-medium capitalize",
                      o.status === st
                        ? st === "hit"
                          ? "bg-kumo-success-tint text-kumo-success"
                          : st === "partial"
                            ? "bg-kumo-warning-tint text-kumo-warning"
                            : "bg-kumo-danger-tint text-kumo-danger"
                        : "bg-kumo-tint text-kumo-subtle"
                    )}
                  >
                    {st}
                  </button>
                ))}
              </div>
              <IconButton
                label="Remove outcome"
                onClick={() => setOutcomes(outcomes.filter((_, j) => j !== i))}
              >
                <TrashIcon size={13} />
              </IconButton>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-2">
              <Input
                aria-label={`Outcome ${i + 1} note`}
                placeholder="Optional 1-line note"
                maxLength={OKR_LIMITS.reviewOutcomeNote}
                className="w-full"
                value={o.note}
                onChange={(e) =>
                  setOutcomes(outcomes.map((it, j) => (j === i ? { ...it, note: e.target.value } : it)))
                }
              />
              <Input
                aria-label={`Outcome ${i + 1} refs`}
                placeholder="BOT-55"
                className="w-full font-mono text-xs"
                value={o.refs}
                onChange={(e) =>
                  setOutcomes(outcomes.map((it, j) => (j === i ? { ...it, refs: e.target.value } : it)))
                }
              />
            </div>
          </div>
        ))}
      </div>

      {reviewType === "weekly" && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
              This week Top 5
            </span>
            {top5.length < OKR_LIMITS.reviewTop5 && (
              <button
                type="button"
                onClick={() => setTop5([...top5, { title: "", refs: "" }])}
                className="text-xs font-medium text-kumo-link hover:underline"
              >
                + Add focus
              </button>
            )}
          </div>
          {top5.map((item, i) => (
            <div
              key={i}
              className="grid grid-cols-[1.25rem_minmax(0,1fr)_8rem_auto] items-center gap-2"
            >
              <span className="font-mono text-xs tabular-nums text-kumo-placeholder">
                {String(i + 1).padStart(2, "0")}
              </span>
              <Input
                aria-label={`Focus ${i + 1}`}
                maxLength={OKR_LIMITS.reviewItemTitle}
                placeholder="Concise focus (put IDs on the right)"
                className="w-full"
                value={item.title}
                onChange={(e) =>
                  setTop5(top5.map((it, j) => (j === i ? { ...it, title: e.target.value } : it)))
                }
              />
              <Input
                aria-label={`Task IDs ${i + 1}`}
                placeholder="BOT-55"
                className="w-full font-mono text-xs"
                value={item.refs}
                onChange={(e) =>
                  setTop5(top5.map((it, j) => (j === i ? { ...it, refs: e.target.value } : it)))
                }
              />
              <IconButton
                label="Remove focus"
                onClick={() => setTop5(top5.filter((_, j) => j !== i))}
              >
                <TrashIcon size={13} />
              </IconButton>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <ShortListEditor
          label="Blockers"
          items={blockers}
          maxItems={OKR_LIMITS.reviewBlockers}
          maxLen={OKR_LIMITS.reviewBullet}
          placeholder="Key blocker (1 line)"
          onChange={setBlockers}
        />
        <ShortListEditor
          label="Decisions"
          items={decisions}
          maxItems={OKR_LIMITS.reviewDecisions}
          maxLen={OKR_LIMITS.reviewBullet}
          placeholder="Key decision (1 line)"
          onChange={setDecisions}
        />
      </div>
    </FormDialog>
  );
}

function ShortListEditor({
  label,
  items,
  maxItems,
  maxLen,
  placeholder,
  onChange
}: {
  label: string;
  items: string[];
  maxItems: number;
  maxLen: number;
  placeholder: string;
  onChange: (next: string[]) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
          {label}
        </span>
        {items.length < maxItems && (
          <button
            type="button"
            onClick={() => onChange([...items, ""])}
            className="text-xs font-medium text-kumo-link hover:underline"
          >
            + Add
          </button>
        )}
      </div>
      {items.map((value, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            aria-label={`${label} ${i + 1}`}
            placeholder={placeholder}
            maxLength={maxLen}
            className="flex-1"
            value={value}
            onChange={(e) => onChange(items.map((it, j) => (j === i ? e.target.value : it)))}
          />
          <IconButton
            label={`Remove ${label.toLowerCase()}`}
            onClick={() => onChange(items.filter((_, j) => j !== i))}
          >
            <TrashIcon size={13} />
          </IconButton>
        </div>
      ))}
    </div>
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
          <Dialog.Title className="truncate text-base font-semibold text-kumo-default">
            {title}
          </Dialog.Title>
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={<XIcon size={14} />}
            aria-label="Close"
            onClick={onClose}
          />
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
          {error != null && (
            <div className="break-words text-xs text-kumo-danger">{(error as Error).message}</div>
          )}
        </form>
      </Dialog>
    </Dialog.Root>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      shape="square"
      icon={children}
      aria-label={label}
      title={label}
      onClick={onClick}
    />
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
