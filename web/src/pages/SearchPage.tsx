import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { CaretDownIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useProjects, useSearch } from "../api/hooks";
import type { EntityKind } from "../api/types";
import { ENTITY_KINDS } from "../api/types";
import { KIND_LABEL } from "../lib/kindLabel";
import { Highlight } from "../components/Highlight";
import { KindBadge } from "../components/KindBadge";
import { Timestamp } from "../components/Timestamp";
import { projectLookup } from "../components/tasks/utils";
import { useDrawer } from "../hooks/useDrawer";
import { displayTitle } from "../lib/entityTitle";
import { excerpt } from "../lib/plainText";
import { usePageTitle } from "../lib/pageTitle";

const SNIPPET_RADIUS = 90;
const COMMON_KINDS = ["task", "note"] as const;
const MORE_KINDS = ENTITY_KINDS.filter((kind) => kind !== "task" && kind !== "note");

function Snippet({ body, query }: { body: string; query: string }) {
  const { text, clippedStart, clippedEnd } = excerpt(body, query, SNIPPET_RADIUS);
  if (!text) return null;
  return (
    <div className="text-xs text-kumo-subtle mt-1 wrap-break-word">
      {clippedStart && "… "}
      <Highlight text={text} query={query} />
      {clippedEnd && " …"}
    </div>
  );
}

export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  usePageTitle("Search");
  const [draft, setDraft] = useState(q);
  // Keep the box in sync when the URL changes (e.g. via the ⌘K modal).
  useEffect(() => setDraft(q), [q]);
  const [kind, setKind] = useState<EntityKind | null>(null);
  const moreKind = MORE_KINDS.find((k) => k === kind);
  const { data } = useSearch(q ? { query: q, kind, limit: 50 } : null);
  const { data: projects } = useProjects();
  const projectMap = useMemo(() => projectLookup(projects), [projects]);
  const drawer = useDrawer();

  function submit() {
    const next = draft.trim();
    setParams(next ? { q: next } : {});
  }

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="page-frame @container max-w-4xl">
        <h1 className="mb-4 flex items-center gap-3 text-xl font-semibold">
          <MagnifyingGlassIcon size={18} className="text-kumo-brand" /> Search
        </h1>
        <Input
          type="search"
          aria-label="Search"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          placeholder="Search tasks, memory, worklogs…"
          autoFocus
          className="w-full"
        />

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <FilterChip label="All" active={kind === null} onClick={() => setKind(null)} />
          {COMMON_KINDS.map((k) => (
            <FilterChip
              key={k}
              label={KIND_LABEL[k]}
              active={kind === k}
              onClick={() => setKind(kind === k ? null : k)}
            />
          ))}
          <div className="hidden flex-wrap gap-1.5 @3xl:flex">
            {MORE_KINDS.map((k) => (
              <FilterChip
                key={k}
                label={KIND_LABEL[k]}
                active={kind === k}
                onClick={() => setKind(kind === k ? null : k)}
              />
            ))}
          </div>
          <div className="@3xl:hidden">
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={
                  <Button
                    size="sm"
                    variant={moreKind ? "primary" : "secondary"}
                    className="h-8 rounded-full capitalize"
                    aria-label="More result types"
                  >
                    {moreKind ? KIND_LABEL[moreKind] : "More"} <CaretDownIcon size={12} />
                  </Button>
                }
              />
              <DropdownMenu.Content align="end">
                {MORE_KINDS.map((k) => (
                  <DropdownMenu.Item
                    key={k}
                    className="capitalize"
                    onClick={() => setKind(kind === k ? null : k)}
                  >
                    {KIND_LABEL[k]}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
          {q && (
            <span className="ml-auto basis-full text-xs text-kumo-subtle tabular-nums @lg:basis-auto">
              {data?.hits.length ?? 0} {data?.hits.length === 1 ? "result" : "results"}
            </span>
          )}
        </div>

        {!q ? (
          <div className="mt-16 text-center text-kumo-subtle">
            <MagnifyingGlassIcon size={24} className="mx-auto mb-3 text-kumo-placeholder" />
            <div className="text-sm">Search your workspace</div>
            <div className="text-xs text-kumo-placeholder mt-1">
              Tasks, memory, worklogs and feedback — by keyword or meaning.
            </div>
          </div>
        ) : data && data.hits.length === 0 ? (
          <div className="mt-16 text-center text-kumo-subtle">
            <div className="text-sm wrap-anywhere">No results for “{q}”</div>
            <div className="text-xs text-kumo-placeholder mt-1">
              Try fewer or different keywords{kind ? ", or clear the kind filter" : ""}.
            </div>
          </div>
        ) : (
          <div className="mt-3 bg-kumo-base border border-kumo-line rounded-lg overflow-hidden divide-y divide-kumo-hairline">
            {data?.hits.map((h) => {
              const project = h.entity.projectId ? projectMap.get(h.entity.projectId) : undefined;
              const idLabel =
                project && h.entity.sequenceId != null ? `${project.key}-${h.entity.sequenceId}` : null;
              return (
                <button
                  key={h.entity.id}
                  type="button"
                  onClick={() => drawer.open(h.entity.id)}
                  className="w-full text-left p-3 flex items-start gap-3 hover:bg-kumo-tint transition-colors"
                >
                  <KindBadge kind={h.entity.kind} compact />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-2 min-w-0">
                      {idLabel && (
                        <span className="font-mono text-xxs text-kumo-placeholder tabular-nums shrink-0">
                          {idLabel}
                        </span>
                      )}
                      <span className="truncate text-sm text-kumo-default">
                        <Highlight text={displayTitle(h.entity)} query={q} />
                      </span>
                    </div>
                    <Snippet body={h.entity.body} query={q} />
                    <div className="text-xxs text-kumo-placeholder mt-1 flex items-center gap-2">
                      {project && <span>{project.name}</span>}
                      <Timestamp value={h.entity.updatedAt} />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function FilterChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`h-8 px-2.5 text-xs rounded-full border capitalize transition-colors ${
        active
          ? "bg-kumo-brand-tint text-kumo-link border-kumo-brand/30"
          : "bg-kumo-base text-kumo-subtle border-kumo-line hover:text-kumo-default"
      }`}
    >
      {label}
    </button>
  );
}
