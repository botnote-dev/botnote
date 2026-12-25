import { Button } from "@cloudflare/kumo/components/button";
import { CheckCircleIcon, ProhibitIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AuthHeader } from "../components/BrandLink";
import { leave } from "../lib/leave";
import { canFollow, redirectTarget, shownHost } from "../lib/oauthRedirect";
import { usePageTitle } from "../lib/pageTitle";
import { useSteadyAttention } from "../lib/steadyAttention";

interface ConsentRequest {
  /** `publisher` is the site whose document named the app, when one did. */
  client: { name: string; publisher: string | null };
  redirectUri: string;
  scope: string;
  resource: string;
  account: { id: string; name: string; email: string };
}

type View =
  | { kind: "loading" }
  | { kind: "review"; request: ConsentRequest }
  | { kind: "leaving"; approved: boolean; to: string; target: string }
  | { kind: "refused"; message: string; returnTo: string | null }
  | { kind: "unavailable" }
  | { kind: "error"; message: string };

// The parameters of an authorization request. They are sent back as they came.
const PARAMETERS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "state",
  "resource"
] as const;

interface Answer {
  status: number;
  body: {
    error?: string;
    message?: string;
    redirectTo?: string | null;
  } & Partial<ConsentRequest>;
}

/** `shown` is what the page told the person: who the connection would act as
 *  and the app's name. The server approves only while both still hold. */
async function ask(
  search: string,
  action?: "approve" | "deny",
  shown?: { account: string; app: string }
): Promise<Answer> {
  const params = new URLSearchParams(search);
  const sent: Record<string, string> = {};
  for (const name of PARAMETERS) {
    const value = params.get(name);
    if (value !== null) sent[name] = value;
  }
  if (shown) Object.assign(sent, shown);
  const res = await fetch(action ? `/v1/oauth/authorize/${action}` : `/v1/oauth/authorize${search}`, {
    method: action ? "POST" : "GET",
    credentials: "include",
    ...(action ? { headers: { "content-type": "application/json" }, body: JSON.stringify(sent) } : {})
  });
  return { status: res.status, body: ((await res.json().catch(() => null)) ?? {}) as Answer["body"] };
}

function Fact({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="px-3 py-2">
      <div className="flex items-baseline justify-between gap-4">
        <dt className="shrink-0 text-xs text-kumo-subtle">{label}</dt>
        <dd className="min-w-0 break-all text-right text-xs font-medium text-kumo-default">{value}</dd>
      </div>
      {note && <p className="mt-1 text-right text-xxs leading-relaxed text-kumo-subtle">{note}</p>}
    </div>
  );
}

function Notice({
  tone,
  title,
  children
}: {
  tone: "success" | "danger" | "neutral";
  title: string;
  children: React.ReactNode;
}) {
  const Icon = tone === "success" ? CheckCircleIcon : tone === "danger" ? WarningIcon : ProhibitIcon;
  const color =
    tone === "success" ? "text-kumo-success" : tone === "danger" ? "text-kumo-danger" : "text-kumo-subtle";
  return (
    <div role={tone === "danger" ? "alert" : "status"} className="flex gap-2.5">
      <Icon size={18} weight="fill" className={`mt-0.5 shrink-0 ${color}`} />
      <div className="space-y-1">
        <div className="text-sm font-semibold text-kumo-default">{title}</div>
        <p className="text-xs leading-relaxed text-kumo-subtle">{children}</p>
      </div>
    </div>
  );
}

/**
 * The OAuth authorization endpoint: an app (claude.ai, ChatGPT, a desktop
 * agent) sent the person here to approve a connection. The answer goes back
 * to the app's redirect URI, which is what this page asks the person to judge.
 */
export function OAuthAuthorizePage() {
  usePageTitle("Connect an app");
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  // `busy` is what the buttons show. A second press can arrive before the
  // page has drawn it, so the answer that counts is kept here.
  const deciding = useRef(false);
  // Set when the server refused an approval because what this page showed no
  // longer holds. A new value makes the page ask again and say what changed.
  const [outdated, setOutdated] = useState<{ what: "account" | "app" } | null>(null);
  const steady = useSteadyAttention();

  /** Turns an answer that is not a plain success into what to show, or
   *  sends the person to sign in. Returns false when there is nothing left
   *  for the caller to do. */
  function settled(answer: Answer): boolean {
    const { status, body } = answer;
    if (status === 401 || body.error === "session_required") {
      navigate(`/login?next=${encodeURIComponent(pathname + search)}`, { replace: true });
      return true;
    }
    if (status === 404) {
      setView({ kind: "unavailable" });
      return true;
    }
    if (body.error === "account_changed" || body.error === "request_changed") {
      setOutdated({ what: body.error === "account_changed" ? "account" : "app" });
      return true;
    }
    if (status === 429) {
      setView({ kind: "error", message: "Too many attempts. Wait a minute and reload." });
      return true;
    }
    if (status === 400) {
      const returnTo = body.redirectTo && canFollow(body.redirectTo) ? body.redirectTo : null;
      setView({
        kind: "refused",
        message: body.message ?? "The app sent a request this server does not understand.",
        returnTo
      });
      return true;
    }
    if (status < 200 || status >= 300) {
      setView({ kind: "error", message: "Could not reach the server. Reload to try again." });
      return true;
    }
    return false;
  }

  useEffect(() => {
    let cancelled = false;
    setView({ kind: "loading" });
    ask(search)
      .then((answer) => {
        if (cancelled || settled(answer)) return;
        setView({ kind: "review", request: answer.body as ConsentRequest });
      })
      .catch(() => {
        if (!cancelled) setView({ kind: "error", message: "Could not reach the server. Reload to try again." });
      });
    return () => {
      cancelled = true;
    };
    // `settled` only closes over values that change with the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, outdated]);

  async function decide(action: "approve" | "deny", request: ConsentRequest) {
    if (deciding.current || !steady) return;
    deciding.current = true;
    setBusy(action);
    try {
      const answer = await ask(
        search,
        action,
        action === "approve" ? { account: request.account.id, app: request.client.name } : undefined
      );
      if (settled(answer)) return;
      const to = answer.body.redirectTo;
      if (!to || !canFollow(to)) {
        setView({ kind: "error", message: "The server answered with an address this page will not open." });
        return;
      }
      setView({
        kind: "leaving",
        approved: action === "approve",
        to,
        target: redirectTarget(request.redirectUri).label
      });
      leave(to);
    } catch {
      setView({ kind: "error", message: "Could not reach the server. Reload to try again." });
    } finally {
      deciding.current = false;
      setBusy(null);
    }
  }

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-kumo-canvas px-4 py-8">
      <div className="w-full max-w-sm bg-kumo-base border border-kumo-line rounded-lg shadow-xs p-6 space-y-5">
        <AuthHeader title="Connect an app" />

        {view.kind === "loading" && <p className="text-xs text-kumo-subtle">Loading…</p>}

        {view.kind === "review" && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void decide("approve", view.request);
            }}
          >
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-kumo-default">Let this app use botnote as you?</h2>
              <p className="text-xs leading-relaxed text-kumo-subtle">
                Approve only if you started this yourself, from the app named below.
              </p>
            </div>
            {outdated && (
              <p role="alert" className="text-xs leading-relaxed text-kumo-danger">
                {outdated.what === "account"
                  ? "This browser is signed in to a different account than this page showed. Check who it is before you approve."
                  : "The app's description changed while this page was open. Check its name before you approve."}
              </p>
            )}
            <dl className="divide-y divide-kumo-line rounded-md border border-kumo-line">
              <Fact
                label="App"
                value={view.request.client.name}
                note={
                  view.request.client.publisher
                    ? `Named by ${shownHost(view.request.client.publisher)}, the site that publishes this app's description.`
                    : "The app gave this name itself. It was not checked."
                }
              />
              <Fact
                label="Sends you back to"
                value={redirectTarget(view.request.redirectUri).label}
                note={
                  redirectTarget(view.request.redirectUri).kind === "app"
                    ? "Your approval is delivered to this address. Your device decides which app opens it, and this server cannot check that."
                    : "Your approval is delivered there and nowhere else."
                }
              />
              <Fact
                label="Signed in as"
                value={view.request.account.name || view.request.account.email}
                note={view.request.account.name ? view.request.account.email : undefined}
              />
            </dl>
            <p className="text-xs leading-relaxed text-kumo-subtle">
              Approving lets the app read and change the projects, tasks and notes you can see, through
              botnote's tools. Disconnect it any time in Settings → API tokens.
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                className="flex-1 justify-center"
                loading={busy === "deny"}
                disabled={busy !== null || !steady}
                onClick={() => decide("deny", view.request)}
              >
                Deny
              </Button>
              <Button
                type="submit"
                variant="primary"
                className="flex-1 justify-center"
                loading={busy === "approve"}
                disabled={busy !== null || !steady}
              >
                Approve
              </Button>
            </div>
          </form>
        )}

        {view.kind === "leaving" && (
          <Notice tone={view.approved ? "success" : "neutral"} title={view.approved ? "Approved" : "Denied"}>
            {view.approved ? "Taking you back to " : "Nothing was connected. Taking you back to "}
            {view.target}. If nothing happens,{" "}
            <a className="text-kumo-link underline" href={view.to}>
              continue there
            </a>
            ; afterwards you can close this page.
          </Notice>
        )}

        {view.kind === "refused" && (
          <>
            <Notice tone="danger" title="This request cannot go ahead">
              {view.message}
              {view.returnTo ? "" : " Nothing was connected. Start again from the app."}
            </Notice>
            {view.returnTo && (
              <a
                href={view.returnTo}
                className="block w-full rounded-md border border-kumo-line px-3 py-2 text-center text-sm font-medium text-kumo-default hover:bg-kumo-tint"
              >
                Return to {redirectTarget(view.returnTo).label}
              </a>
            )}
          </>
        )}

        {view.kind === "unavailable" && (
          <Notice tone="neutral" title="Signing in from an app is not available here">
            This botnote server does not offer it. Connect the app with an API token from Settings → API
            tokens instead.
          </Notice>
        )}

        {view.kind === "error" && (
          <Notice tone="danger" title="Something went wrong">
            {view.message}
          </Notice>
        )}
      </div>
    </div>
  );
}
