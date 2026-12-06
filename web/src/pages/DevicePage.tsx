import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { CheckCircleIcon, ProhibitIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api/client";

interface DeviceRequest {
  userCode: string;
  clientName: string;
  hostname: string;
  requesterIp: string;
  status: "pending" | "approved" | "denied" | "delivered";
  createdAt: string;
  expiresAt: string;
}

type View =
  | { kind: "enter" }
  | { kind: "loading" }
  | { kind: "review"; request: DeviceRequest }
  | { kind: "approved"; tokenName: string }
  | { kind: "denied" }
  | { kind: "decided" }
  | { kind: "expired" }
  | { kind: "unknown" }
  | { kind: "error"; message: string };

// Same limit as the name field of POST /v1/tokens.
const TOKEN_NAME_MAX_LENGTH = 200;

class DeviceApiError extends Error {
  constructor(
    public status: number,
    public code: string
  ) {
    super(code);
  }
}

/** Approving needs a browser session, so anything short of one goes through
 *  the sign-in page and comes back to this code. */
function goSignIn(): never {
  const here = window.location.pathname + window.location.search;
  window.location.href = `/login?next=${encodeURIComponent(here)}`;
  throw new DeviceApiError(401, "unauthenticated");
}

async function deviceRequest<T>(code: string, action?: "approve" | "deny", payload?: unknown): Promise<T> {
  const res = await fetch(`/v1/auth/device/${encodeURIComponent(code)}${action ? `/${action}` : ""}`, {
    method: action ? "POST" : "GET",
    credentials: "include",
    ...(payload === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  });
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (res.status === 401 || body?.error === "session_required") goSignIn();
  if (!res.ok) throw new DeviceApiError(res.status, body?.error ?? "");
  return body as T;
}

function viewForError(err: unknown): View {
  if (err instanceof DeviceApiError) {
    if (err.code === "expired_code") return { kind: "expired" };
    if (err.code === "unknown_code") return { kind: "unknown" };
    if (err.code === "already_decided") return { kind: "decided" };
    if (err.status === 429) return { kind: "error", message: "Too many attempts. Wait a minute and try again." };
    if (err.status === 400) return { kind: "error", message: "The server did not accept that token name. Reload and try another." };
  }
  return { kind: "error", message: "Could not reach the server. Reload to try again." };
}

function minutesLeft(expiresAt: string): number {
  return Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 60_000));
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 px-3 py-2">
      <dt className="shrink-0 text-xs text-kumo-subtle">{label}</dt>
      <dd className="min-w-0 break-all text-right text-xs font-medium text-kumo-default">{value}</dd>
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

export function DevicePage() {
  const [params, setParams] = useSearchParams();
  const code = (params.get("code") ?? "").trim();
  const [view, setView] = useState<View>(code ? { kind: "loading" } : { kind: "enter" });
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const name = tokenName.trim();

  useEffect(() => {
    if (!code) {
      setView({ kind: "enter" });
      return;
    }
    let cancelled = false;
    setView({ kind: "loading" });
    deviceRequest<DeviceRequest>(code)
      .then((request) => {
        if (cancelled) return;
        setView(request.status === "pending" ? { kind: "review", request } : { kind: "decided" });
      })
      .catch((err) => {
        if (!cancelled) setView(viewForError(err));
      });
    api
      .whoami()
      .then((who) => {
        if (!cancelled && who.user) setAccount(who.user.name || who.user.email);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [code]);

  async function decide(action: "approve" | "deny") {
    if (busy || (action === "approve" && !name)) return;
    setBusy(action);
    try {
      await deviceRequest(code, action, action === "approve" ? { name } : undefined);
      setView(action === "approve" ? { kind: "approved", tokenName: name } : { kind: "denied" });
    } catch (err) {
      setView(viewForError(err));
    } finally {
      setBusy(null);
    }
  }

  function onEnter(e: React.FormEvent) {
    e.preventDefault();
    if (typed.trim()) setParams({ code: typed.trim().toUpperCase() }, { replace: true });
  }

  const startOver = (
    <Button variant="secondary" className="w-full justify-center" onClick={() => setParams({}, { replace: true })}>
      Enter another code
    </Button>
  );

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-kumo-canvas px-4 py-8">
      <div className="w-full max-w-sm bg-kumo-base border border-kumo-line rounded-lg shadow-xs p-6 space-y-5">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-md bg-kumo-brand flex items-center justify-center text-white text-sm font-bold">
            b
          </div>
          <div>
            <div className="text-sm font-semibold text-kumo-default leading-tight">botnote</div>
            <div className="text-xxs text-kumo-subtle">Connect a device</div>
          </div>
        </div>

        {view.kind === "loading" && <p className="text-xs text-kumo-subtle">Loading…</p>}

        {view.kind === "enter" && (
          <form onSubmit={onEnter} className="space-y-4">
            <p className="text-xs leading-relaxed text-kumo-subtle">
              Enter the code that <code className="text-kumo-default">botnote setup</code> printed in your
              terminal.
            </p>
            <Input
              label="Code"
              autoFocus
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX"
              className="w-full font-mono tracking-widest uppercase"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
            <Button type="submit" variant="primary" className="w-full justify-center" disabled={!typed.trim()}>
              Continue
            </Button>
          </form>
        )}

        {view.kind === "review" && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void decide("approve");
            }}
          >
            <div className="space-y-1">
              <h1 className="text-sm font-semibold text-kumo-default">Give this device access?</h1>
              <p className="text-xs leading-relaxed text-kumo-subtle">
                Approve only if you just ran <code className="text-kumo-default">botnote setup</code> yourself
                and the code matches the one in your terminal.
              </p>
            </div>
            <div className="rounded-md border border-kumo-line bg-kumo-tint px-3 py-2.5 text-center font-mono text-lg font-semibold tracking-[0.2em] text-kumo-default">
              {view.request.userCode}
            </div>
            <dl className="divide-y divide-kumo-line rounded-md border border-kumo-line">
              <Fact label="Client" value={view.request.clientName} />
              <Fact label="Machine" value={view.request.hostname} />
              <Fact label="Requested from" value={view.request.requesterIp} />
              <Fact
                label="Requested"
                value={`${new Date(view.request.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}, expires in ${minutesLeft(view.request.expiresAt)} min`}
              />
            </dl>
            <Input
              label="Token name"
              required
              autoComplete="off"
              maxLength={TOKEN_NAME_MAX_LENGTH}
              placeholder="e.g. my laptop"
              description="Shown as the author of everything written with this token."
              className="w-full"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              disabled={busy !== null}
            />
            <p className="text-xs leading-relaxed text-kumo-subtle">
              Approving creates an API token{account ? ` for ${account}` : " for your account"} with this
              name. It can do everything you can. Revoke it any time in Settings → API tokens.
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                className="flex-1 justify-center"
                loading={busy === "deny"}
                disabled={busy !== null}
                onClick={() => decide("deny")}
              >
                Deny
              </Button>
              <Button
                type="submit"
                variant="primary"
                className="flex-1 justify-center"
                loading={busy === "approve"}
                disabled={busy !== null || !name}
              >
                Approve
              </Button>
            </div>
          </form>
        )}

        {view.kind === "approved" && (
          <Notice tone="success" title="Approved">
            Return to your terminal: the command there receives the token “{view.tokenName}” within a few
            seconds. You can close this page.
          </Notice>
        )}

        {view.kind === "denied" && (
          <Notice tone="neutral" title="Denied">
            No token was created. The command in the terminal will stop.
          </Notice>
        )}

        {view.kind === "decided" && (
          <>
            <Notice tone="neutral" title="Already answered">
              This request was already approved or denied. A code works once; run{" "}
              <code className="text-kumo-default">botnote setup</code> again for a new one.
            </Notice>
            {startOver}
          </>
        )}

        {view.kind === "expired" && (
          <>
            <Notice tone="danger" title="This code has expired">
              Codes are valid for 10 minutes. Run <code className="text-kumo-default">botnote setup</code>{" "}
              again in your terminal to get a new one.
            </Notice>
            {startOver}
          </>
        )}

        {view.kind === "unknown" && (
          <>
            <Notice tone="danger" title="No request has this code">
              Check the code in your terminal and try again.
            </Notice>
            {startOver}
          </>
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
