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
  | { kind: "approved"; request: DeviceRequest }
  | { kind: "denied" }
  | { kind: "decided" }
  | { kind: "expired" }
  | { kind: "unknown" }
  | { kind: "error"; message: string };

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

async function deviceRequest<T>(code: string, action?: "approve" | "deny"): Promise<T> {
  const res = await fetch(`/v1/auth/device/${encodeURIComponent(code)}${action ? `/${action}` : ""}`, {
    method: action ? "POST" : "GET",
    credentials: "include"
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

  async function decide(action: "approve" | "deny", request: DeviceRequest) {
    if (busy) return;
    setBusy(action);
    try {
      await deviceRequest(code, action);
      setView(action === "approve" ? { kind: "approved", request } : { kind: "denied" });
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
          <div className="space-y-4">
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
            <p className="text-xs leading-relaxed text-kumo-subtle">
              Approving creates an API token{account ? ` for ${account}` : " for your account"} named “
              {view.request.clientName} on {view.request.hostname}”. It can do everything you can. Revoke it
              any time in Settings → API tokens.
            </p>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                className="flex-1 justify-center"
                loading={busy === "deny"}
                disabled={busy !== null}
                onClick={() => decide("deny", view.request)}
              >
                Deny
              </Button>
              <Button
                variant="primary"
                className="flex-1 justify-center"
                loading={busy === "approve"}
                disabled={busy !== null}
                onClick={() => decide("approve", view.request)}
              >
                Approve
              </Button>
            </div>
          </div>
        )}

        {view.kind === "approved" && (
          <Notice tone="success" title="Approved">
            {view.request.clientName} on {view.request.hostname} now has its own API token. Return to your
            terminal; you can close this page.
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
