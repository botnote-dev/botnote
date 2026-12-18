import { Button } from "@cloudflare/kumo/components/button";
import { cn } from "@cloudflare/kumo/utils";
import { ArrowLeftIcon, CheckIcon, CopyIcon, PlugsConnectedIcon } from "@phosphor-icons/react";
import { formatDistanceToNow } from "date-fns";
import { useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { SetupStatus } from "../../api/types";
import { usePageTitle } from "../../lib/pageTitle";
import { useModals } from "../../state/modals";
import { useAgentStatus } from "./useFirstRun";

const CARD = "rounded-lg border border-kumo-line bg-kumo-base";
const TRACK_SENTENCE = "Use botnote to manage work in this repository";

const SEEN_VIA: Record<NonNullable<SetupStatus["via"]>, string> = {
  mcp: "An agent called this instance",
  token: "An API token was used",
  write: "An agent stored something here"
};

/**
 * Teaches the one thing a new instance needs: connect a coding agent and tell
 * it what to track. `firstRun` is the empty instance, where the page gives
 * way to the calendar on the first project or task; otherwise it is the same
 * guide opened from Settings.
 */
export function FirstRunGuide({ firstRun }: { firstRun: boolean }) {
  usePageTitle("Connect your agent");
  const { open } = useModals();
  const { data: status } = useAgentStatus();
  const origin = window.location.origin;
  const connected = Boolean(status?.agentSeenAt);

  return (
    <div className="h-full overflow-y-auto bg-kumo-canvas scrollbar-thin">
      <div className="mx-auto max-w-2xl space-y-5 px-4 py-8 md:px-6 md:py-14">
        {!firstRun && (
          <Link
            to="/settings/connect"
            className="inline-flex items-center gap-1 text-xs text-kumo-subtle hover:text-kumo-default"
          >
            <ArrowLeftIcon size={12} />
            Back to Settings
          </Link>
        )}
        <header className="space-y-2">
          <div className="flex items-center gap-2.5">
            <PlugsConnectedIcon size={20} className="shrink-0 text-kumo-brand" />
            <h1 className="text-xl font-semibold text-kumo-default">Connect your agent</h1>
          </div>
        </header>

        <ol className="space-y-3">
          <Step n={1} title="Tell your agent" done={connected}>
            <AgentPrompt status={status} />
            <details>
              <summary className="mb-2 cursor-pointer text-sm text-kumo-subtle">
                Use a terminal instead
              </summary>
              <CopyLine text={`npx botnote setup --url ${origin}`} label="Copy the setup command" />
            </details>
          </Step>

          <Step n={2} title="Say what to track" active={connected}>
            <CopyLine
              text={TRACK_SENTENCE}
              label="Copy the sentence that starts tracking"
              primary={connected}
            />
            {firstRun && (
              <p className="text-sm text-kumo-subtle">
                Your calendar opens when the first project or task arrives.
              </p>
            )}
          </Step>
        </ol>

        <p className="px-1 text-xs text-kumo-subtle">
          No agent at hand?{" "}
          <button
            type="button"
            className="text-kumo-link hover:underline"
            onClick={() => open({ kind: "new-project" })}
          >
            Create a project by hand
          </button>
          {" · "}
          <a
            href="https://botnote.net/docs/quickstart"
            target="_blank"
            rel="noreferrer"
            className="text-kumo-link hover:underline"
          >
            Read the docs
          </a>
        </p>
      </div>
    </div>
  );
}

export function AgentPrompt({ status }: { status?: SetupStatus }) {
  return (
    <>
      <p className="text-sm text-kumo-subtle">
        Paste this into your coding agent in the project you want to track.
      </p>
      <CopyLine
        text={`Read ${window.location.origin}/setup.md and set up botnote`}
        label="Copy the sentence for your agent"
        primary={!status?.agentSeenAt}
      />
      <ConnectionStatus status={status} />
    </>
  );
}

function Step({
  n,
  title,
  done,
  active,
  children
}: {
  n: number;
  title: string;
  done?: boolean;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <li className={cn(CARD, "px-4 py-4 md:px-5", active && "border-kumo-brand")}>
      <div className="flex items-center gap-2.5">
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full text-xxs font-semibold",
            done ? "bg-kumo-success-tint text-kumo-success" : "bg-kumo-brand-tint text-kumo-brand"
          )}
        >
          {done ? <CheckIcon size={11} weight="bold" aria-label={`Step ${n} done`} /> : n}
        </span>
        <h2 className="text-lg font-semibold text-kumo-default">{title}</h2>
      </div>
      <div className="mt-3 space-y-3 md:pl-[30px]">{children}</div>
    </li>
  );
}

/** One line of text to copy whole. If the clipboard is unavailable (plain
 *  http on a LAN address) the line is selected instead, ready for Ctrl+C. */
export function CopyLine({ text, label, primary }: { text: string; label: string; primary?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "selected">("idle");
  const textRef = useRef<HTMLElement>(null);

  function settle(next: "copied" | "selected") {
    setState(next);
    setTimeout(() => setState("idle"), 1600);
  }

  function selectText() {
    const node = textRef.current;
    if (!node) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    settle("selected");
  }

  function copy() {
    if (!navigator.clipboard) return selectText();
    navigator.clipboard.writeText(text).then(() => settle("copied"), selectText);
  }

  const icon = state === "copied" ? <CheckIcon size={13} weight="bold" /> : <CopyIcon size={13} />;
  return (
    <div
      className={cn(
        "flex gap-2 rounded-md border bg-kumo-recessed",
        primary
          ? "flex-col border-kumo-line p-2 pl-3 sm:flex-row sm:items-center sm:py-1.5 sm:pr-1.5"
          : "items-center border-kumo-hairline py-1.5 pr-1.5 pl-3"
      )}
    >
      <code
        ref={textRef}
        className={cn(
          "min-w-0 flex-1 font-mono leading-relaxed whitespace-pre-wrap wrap-anywhere text-kumo-default",
          primary ? "text-[13px]" : "text-xs"
        )}
      >
        {text}
      </code>
      {primary ? (
        <Button
          type="button"
          variant="primary"
          size="sm"
          icon={icon}
          aria-label={label}
          onClick={copy}
          className="shrink-0 self-end sm:self-auto"
        >
          {state === "copied" ? "Copied" : state === "selected" ? "Selected" : "Copy"}
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          shape="square"
          icon={icon}
          aria-label={label}
          title={state === "copied" ? "Copied" : "Copy"}
          onClick={copy}
          className={cn("shrink-0", state === "copied" ? "text-kumo-success" : "text-kumo-subtle")}
        />
      )}
    </div>
  );
}

function ConnectionStatus({ status }: { status: SetupStatus | undefined }) {
  const seen = status?.agentSeenAt && status.via ? { at: status.agentSeenAt, via: status.via } : null;
  return (
    <div
      role="status"
      aria-label="Agent connection"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-kumo-hairline pt-3 text-xs"
    >
      {seen ? (
        <>
          <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-kumo-success-tint text-kumo-success">
            <CheckIcon size={10} weight="bold" />
          </span>
          <span className="font-medium text-kumo-success">Connected</span>
          <span className="basis-full text-kumo-subtle sm:basis-auto">
            {SEEN_VIA[seen.via]} {formatDistanceToNow(new Date(seen.at), { addSuffix: true })}.
          </span>
        </>
      ) : (
        <>
          <span className="relative flex size-4 shrink-0 items-center justify-center">
            <span className="absolute size-2.5 rounded-full bg-kumo-brand opacity-40 motion-safe:animate-ping" />
            <span className="size-1.5 rounded-full bg-kumo-brand" />
          </span>
          <span className="font-medium text-kumo-default">Waiting for your agent…</span>
          <span className="basis-full text-kumo-subtle sm:basis-auto">This updates by itself.</span>
        </>
      )}
    </div>
  );
}
