import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Combobox } from "@cloudflare/kumo/components/combobox";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Meter } from "@cloudflare/kumo/components/meter";
import { Select } from "@cloudflare/kumo/components/select";
import { SensitiveInput } from "@cloudflare/kumo/components/sensitive-input";
import { Switch } from "@cloudflare/kumo/components/switch";
import { cn } from "@cloudflare/kumo/utils";
import {
  ArrowLeftIcon,
  ArrowsClockwiseIcon,
  BrainIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CheckIcon,
  DotsThreeIcon,
  GearSixIcon,
  InfoIcon,
  KeyIcon,
  PlugIcon,
  PlusIcon,
  SignOutIcon,
  TrashIcon,
  UserIcon,
  UserPlusIcon,
  UsersIcon,
  WarningCircleIcon,
  WarningIcon,
  type Icon
} from "@phosphor-icons/react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MemberAvatar } from "../components/tasks/Assignee";
import { Timestamp } from "../components/Timestamp";
import { squareAvatar } from "../lib/avatarImage";
import { Link as RouterLink, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { browserTimezone } from "../components/onboarding/useFirstRun";
import { ConnectSection } from "../components/onboarding/ConnectSection";
import { CopyLine } from "../components/onboarding/FirstRunGuide";
import { SelectField } from "../components/SelectField";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePageTitle } from "../lib/pageTitle";
import { api, type AccountUser, type Invite, type Member } from "../api/client";
import {
  useBackfillEmbeddings,
  useCreateToken,
  useEmbeddingSettings,
  useHealth,
  useMe,
  useMembers,
  useReindexEmbeddings,
  useRevokeToken,
  useTokens,
  useUpdateEmbeddingSettings,
  useUpdateWorkspaceSettings,
  useWorkspaceSettings
} from "../api/hooks";
import type { CreatedToken, EmbeddingSettings, EmbeddingStatusReason, Token } from "../api/types";
import {
  EMBEDDING_PRESETS,
  VECTOR_DIMENSIONS,
  compatibilityHint,
  isValidLocalModelId,
  presetById,
  presetFor,
  type EmbeddingPresetId
} from "../lib/embeddingPresets";

const MAX_EMBEDDING_BACKFILL = 100000;

const CARD = "rounded-lg border border-kumo-line bg-kumo-base";

const SECTIONS = [
  { id: "account", label: "Account", icon: UserIcon, content: AccountSection },
  { id: "workspace", label: "Workspace", icon: UsersIcon, content: WorkspaceSection },
  { id: "connect", label: "Connect", icon: PlugIcon, content: ConnectSection },
  { id: "tokens", label: "API tokens", icon: KeyIcon, content: TokensSection },
  { id: "search", label: "Search", icon: BrainIcon, content: EmbeddingSection }
];

const LEGACY = new Map([
  ["members", "workspace?section=members"],
  ["cli", "connect?client=cli"],
  ["plugin", "connect?client=claude"],
  ["mcp", "connect?client=mcp"],
  ["embeddings", "search"]
]);

export function SettingsPage() {
  const { section } = useParams();
  const mobile = useIsMobile();
  const { data: health } = useHealth();
  const current = SECTIONS.find((item) => item.id === section);
  usePageTitle(current ? `Settings · ${current.label}` : "Settings");
  if (section === "about" && mobile) return <Navigate replace to="/settings" />;
  if (!current && (section || !mobile)) {
    return <Navigate replace to={`/settings/${LEGACY.get(section ?? "") ?? "account"}`} />;
  }
  return (
    <div className="flex h-full bg-kumo-canvas">
      {(!mobile || !current) && (
        <nav
          aria-label="Settings"
          className="flex w-full shrink-0 flex-col gap-4 overflow-y-auto border-r border-kumo-line bg-kumo-base p-3 md:w-48 lg:w-52"
        >
          <div className="flex items-center gap-2 px-3 pt-3 text-lg font-semibold">
            <GearSixIcon size={18} className="text-kumo-brand" /> Settings
          </div>
          <div className="space-y-1">
            {SECTIONS.map((item) => (
              <RouterLink
                key={item.id}
                to={`/settings/${item.id}`}
                aria-current={current === item ? "page" : undefined}
                className={cn(
                  "flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm md:min-h-9",
                  current === item ? "bg-kumo-brand-tint font-medium text-kumo-link" : "hover:bg-kumo-tint"
                )}
              >
                <item.icon size={17} />
                {item.label}
                {mobile && <CaretRightIcon className="ml-auto" />}
              </RouterLink>
            ))}
          </div>
          <footer className="mt-auto space-y-2 border-t border-kumo-line p-3 text-xs text-kumo-subtle">
            <div>botnote {health && `v${health.version}`}</div>
            <div className="flex flex-wrap gap-x-3">
              <Link href="https://botnote.net/docs" target="_blank" rel="noreferrer">
                Docs
              </Link>
              <Link href="https://botnote.net/docs/reference/rest-api" target="_blank" rel="noreferrer">
                API
              </Link>
              <Link href="https://github.com/botnote-dev/botnote" target="_blank" rel="noreferrer">
                GitHub
              </Link>
            </div>
          </footer>
        </nav>
      )}
      {current && (
        <div key={current.id} className="@container min-w-0 flex-1 overflow-y-auto scrollbar-thin">
          <div className="mx-auto max-w-3xl space-y-6 px-4 py-5 @xl:px-8 @xl:py-8">
            {mobile && (
              <RouterLink className="inline-flex items-center gap-1 text-sm text-kumo-link" to="/settings">
                <ArrowLeftIcon /> Settings
              </RouterLink>
            )}
            <h1 className="text-xl font-semibold">{current.label}</h1>
            <current.content />
          </div>
        </div>
      )}
    </div>
  );
}

function Field({
  label,
  htmlFor,
  className,
  children
}: {
  label: string;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
}) {
  const labelClass = "block text-sm font-medium text-kumo-default";
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className={labelClass}>
          {label}
        </label>
      ) : (
        <div className={labelClass}>{label}</div>
      )}
      {children}
    </div>
  );
}

type NoticeTone = "info" | "success" | "warning" | "error" | "neutral";

const NOTICE_STYLE: Record<
  NoticeTone,
  { variant: "default" | "alert" | "error" | "secondary"; icon: Icon; className?: string }
> = {
  info: { variant: "default", icon: InfoIcon },
  success: {
    variant: "default",
    icon: CheckCircleIcon,
    className: "bg-kumo-success-tint text-kumo-success"
  },
  warning: { variant: "alert", icon: WarningIcon },
  error: { variant: "error", icon: WarningCircleIcon },
  neutral: { variant: "secondary", icon: InfoIcon }
};

function Notice({ tone, children }: { tone: NoticeTone; children: ReactNode }) {
  const { variant, icon: NoticeIcon, className } = NOTICE_STYLE[tone];
  return (
    <Banner
      variant={variant}
      icon={<NoticeIcon size={14} weight="fill" />}
      description={<span className="text-sm leading-relaxed">{children}</span>}
      className={cn("items-start", className)}
    />
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function AccountSection() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const { data: auth } = useQuery({ queryKey: ["auth-status"], queryFn: api.authStatus });
  const { data: who } = useQuery({ queryKey: ["whoami"], queryFn: api.whoami });
  const noAccounts = auth?.setupRequired === true;
  // Logging out ends a browser session; a request that got in without one has nothing to end.
  const hasSession = who?.via === "cookie";

  async function onLogout() {
    if (busy) return;
    setBusy(true);
    try {
      await api.logout();
    } catch {
      // Even if the server call fails, fall through to the login page —
      // clearing the cookie locally is the user-visible part.
    }
    navigate("/login", { replace: true });
  }

  return (
    <>
      {noAccounts && (
        <Notice tone="info">
          This instance has no accounts yet. {NO_ACCOUNT_ACCESS[who?.via ?? "auth_disabled"]}
        </Notice>
      )}
      {noAccounts && (
        <div className={cn(CARD, "flex flex-wrap items-center justify-between gap-3 px-4 py-3")}>
          <div className="min-w-0 flex-1 basis-64">
            <p className="text-sm text-kumo-subtle">
              Create an account to invite others and receive assignment and status updates in Inbox.
              Signing in turns authentication on immediately — if you already connected agents (especially
              with Docker), re-run <code className="font-mono text-xs">npx botnote setup</code> afterwards
              to approve an API token.
            </p>
          </div>
          <Button
            variant="primary"
            icon={<UserPlusIcon size={13} />}
            onClick={() => navigate("/login")}
            className="shrink-0"
          >
            Create the owner account
          </Button>
        </div>
      )}
      {who?.user && <ProfileCard key={who.user.id} account={who.user} />}
      {hasSession && (
        <div className="border-t border-kumo-line pt-5">
          <Button
            variant="secondary-destructive"
            icon={<SignOutIcon size={13} />}
            disabled={busy}
            onClick={onLogout}
            className="shrink-0"
          >
            Log out
          </Button>
        </div>
      )}
    </>
  );
}

const NO_ACCOUNT_ACCESS: Record<"cookie" | "bearer" | "trusted_origin" | "auth_disabled", string> = {
  cookie: "You got in with the instance password.",
  bearer: "You got in with an API token.",
  trusted_origin: "Requests from this machine are trusted without signing in.",
  auth_disabled: "Anyone who can reach this address can read and change everything in it."
};

function inviteUrl(token: string): string {
  return `${window.location.origin}/invite/${token}`;
}

function OneTimeValue({
  kind,
  value,
  onDone
}: {
  kind: "link" | "token";
  value: string;
  onDone: () => void;
}) {
  return (
    <section className={cn(CARD, "space-y-3 p-3")}>
      <div className="flex items-center justify-between gap-2">
        <p role="status" className="text-sm font-medium">
          Copy this {kind} now. It won’t be shown again.
        </p>
        <Button type="button" size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
      <CopyLine label={`Copy ${kind}`} text={value} primary />
    </section>
  );
}

function MembersSection() {
  const [me, setMe] = useState<AccountUser | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [fresh, setFresh] = useState<{ id: string; url: string } | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canManage = me?.role === "owner" || me?.role === "admin";

  async function load(manage: boolean) {
    const [m, i] = await Promise.all([
      api.listMembers(),
      manage ? api.listInvites() : Promise.resolve([] as Invite[])
    ]);
    setMembers(m);
    setInvites(i);
  }

  useEffect(() => {
    let cancelled = false;
    api
      .whoami()
      .then(async (who) => {
        if (cancelled) return;
        setMe(who.user);
        if (who.user) await load(who.user.role !== "member");
        else setMembers([]);
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      await load(canManage);
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  }

  function onInvite(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const invite = await api.createInvite(email.trim() ? { email: email.trim() } : {});
      setFresh({ id: invite.id, url: inviteUrl(invite.token) });
      setEmail("");
    });
  }

  function onRemove(member: Member) {
    if (
      !confirm(
        `Remove ${member.name} (${member.email})? Their sign-in and API tokens stop working. What they wrote stays, and their projects pass to the owner.`
      )
    ) {
      return;
    }
    void run(() => api.removeMember(member.id));
  }

  if (members && !me) {
    return (
      <RouterLink className="text-sm text-kumo-link" to="/settings/account">
        Create an owner account to invite members
      </RouterLink>
    );
  }

  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Members</h2>
      <p className="text-sm text-kumo-subtle">
        Members can see shared projects. Your private projects stay private.
      </p>
      {error && <Notice tone="error">{error}</Notice>}

      <div className={cn(CARD, "overflow-hidden")}>
        {!members && (
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-kumo-subtle">
            <Loader size="sm" /> Loading…
          </div>
        )}
        {members?.map((m) => (
          <div
            key={m.id}
            className="grid grid-cols-[auto_1fr_4.5rem_2.25rem] items-center gap-2 border-b border-kumo-hairline px-3 py-3 last:border-b-0"
          >
            <MemberAvatar id={m.id} name={m.name} size={28} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-kumo-default">
                {m.name}
                {m.id === me?.id && <span className="text-kumo-subtle"> (you)</span>}
              </div>
              <div className="text-xs text-kumo-subtle wrap-anywhere">{m.email}</div>
            </div>
            <Badge variant="secondary" className="justify-self-start text-xs capitalize">
              {m.role}
            </Badge>
            <div className="w-9">
              {canManage && m.id !== me?.id && (me?.role === "owner" || m.role === "member") && (
                <DropdownMenu>
                  <DropdownMenu.Trigger
                    render={
                      <Button
                        variant="ghost"
                        shape="square"
                        disabled={busy}
                        icon={<DotsThreeIcon size={18} />}
                        aria-label={`Manage ${m.name}`}
                      />
                    }
                  />
                  <DropdownMenu.Content align="end">
                    {me?.role === "owner" && (
                      <DropdownMenu.Item
                        onClick={() =>
                          void run(async () => {
                            await api.setMemberRole(m.id, m.role === "admin" ? "member" : "admin");
                          })
                        }
                      >
                        {m.role === "admin" ? "Make member" : "Make admin"}
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item className="text-kumo-danger" onClick={() => onRemove(m)}>
                      Remove member
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu>
              )}
            </div>
          </div>
        ))}
      </div>

      {canManage && (
        <form onSubmit={onInvite} className={cn(CARD, "overflow-hidden")}>
          <div className="space-y-3 px-4 py-3">
            <div className="flex flex-col gap-2 @lg:flex-row @lg:items-end">
              <Field
                label="Limit invite to email (optional)"
                htmlFor="invite-email"
                className="min-w-0 flex-1"
              >
                <Input
                  id="invite-email"
                  type="email"
                  className="w-full"
                  placeholder="name@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                />
              </Field>
              <Button type="submit" variant="primary" icon={<PlusIcon size={14} />} disabled={busy}>
                Create invite link
              </Button>
            </div>
            <p className="text-xs text-kumo-subtle">
              Single-use link, valid for 7 days. Leave email blank to let anyone with the link join.
            </p>
            {fresh && <OneTimeValue kind="link" value={fresh.url} onDone={() => setFresh(null)} />}
            {invites.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xxs font-medium tracking-wider text-kumo-subtle uppercase">
                  Open invites
                </div>
                {invites.map((i) => (
                  <div key={i.id} className="flex items-center gap-2 text-xs text-kumo-default">
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      {i.email ?? "Anyone with the link"}
                      <span className="block text-kumo-subtle @lg:inline">
                        {" "}
                        · expires <Timestamp value={i.expiresAt} />
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api.revokeInvite(i.id);
                          if (fresh?.id === i.id) setFresh(null);
                        })
                      }
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

function ProfileCard({ account }: { account: AccountUser }) {
  const [user, setUser] = useState(account);
  const [name, setName] = useState(account.name);
  const [savingName, setSavingName] = useState(false);
  const [savingPicture, setSavingPicture] = useState(false);
  const pictureInput = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: NoticeTone; text: string } | null>(null);

  function afterProfileChange(next: AccountUser) {
    setUser(next);
    void queryClient.invalidateQueries({ queryKey: ["whoami"] });
    void queryClient.invalidateQueries({ queryKey: ["members"] });
    void queryClient.invalidateQueries({ queryKey: ["me"] });
  }

  async function onPickPicture(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || savingPicture) return;
    setSavingPicture(true);
    setResult(null);
    try {
      afterProfileChange((await api.setAvatar(await squareAvatar(file))).user);
      setResult({ tone: "success", text: "Picture saved." });
    } catch {
      setResult({ tone: "error", text: "Could not use that picture. Try a PNG or JPEG." });
    }
    setSavingPicture(false);
  }

  async function onRemovePicture() {
    setSavingPicture(true);
    setResult(null);
    try {
      afterProfileChange((await api.removeAvatar()).user);
    } catch {
      setResult({ tone: "error", text: "Could not remove the picture." });
    }
    setSavingPicture(false);
  }

  async function onSaveName() {
    if (savingName || !name.trim()) return;
    setSavingName(true);
    setResult(null);
    try {
      const res = await api.updateProfile({ name: name.trim() });
      afterProfileChange(res.user);
      setResult({ tone: "success", text: "Name saved." });
    } catch {
      setResult({ tone: "error", text: "Could not save the name." });
    }
    setSavingName(false);
  }

  async function onSave(e: FormEvent) {
    e.preventDefault();
    if (busy || !current || next.length < 8) return;
    setBusy(true);
    setResult(null);
    try {
      await api.changePassword({ currentPassword: current, newPassword: next });
      setCurrent("");
      setNext("");
      setResult({ tone: "success", text: "Password changed. Your other browsers were signed out." });
    } catch (err) {
      const wrong = errorText(err).includes("invalid_password");
      setResult({
        tone: "error",
        text: wrong ? "The current password is wrong." : "Could not change the password."
      });
    }
    setBusy(false);
  }

  return (
    <section className={cn(CARD, "overflow-hidden")}>
      <div className="space-y-5 p-5">
        <div className="flex items-center gap-3">
          <MemberAvatar id={user.id} name={user.name} size={48} />
          <div className="min-w-0 flex-1">
            <div className="text-lg font-semibold wrap-anywhere">{user.name}</div>
            <div className="text-sm text-kumo-subtle wrap-anywhere">
              {user.email} · {user.role}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <input
                ref={pictureInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                aria-label="Profile picture file"
                onChange={onPickPicture}
              />
              <Button
                type="button"
                variant="secondary"
                loading={savingPicture}
                disabled={savingPicture}
                onClick={() => pictureInput.current?.click()}
              >
                {user.avatar ? "Change picture" : "Upload picture"}
              </Button>
              {user.avatar && (
                <Button type="button" variant="ghost" disabled={savingPicture} onClick={onRemovePicture}>
                  Remove
                </Button>
              )}
            </div>
          </div>
        </div>
        <form
          className="flex flex-col gap-2 @md:flex-row @md:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            void onSaveName();
          }}
        >
          <Field label="Name" htmlFor="profile-name" className="w-full @md:max-w-xs">
            <Input
              id="profile-name"
              autoComplete="name"
              className="w-full"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={savingName}
            />
          </Field>
          <Button
            type="submit"
            variant="secondary"
            loading={savingName}
            disabled={savingName || !name.trim() || name.trim() === user.name}
          >
            Save name
          </Button>
        </form>
        <details className="border-t border-kumo-line pt-4">
          <summary className="cursor-pointer text-sm font-medium">Change password</summary>
          <form onSubmit={onSave} className="mt-4 max-w-[340px] space-y-3 @2xl:max-w-2xl">
            <div className="grid max-w-2xl items-start gap-3 @2xl:grid-cols-2">
              <Field label="Current password" htmlFor="current-password">
                <Input
                  id="current-password"
                  type="password"
                  autoComplete="current-password"
                  className="w-full"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                  disabled={busy}
                />
              </Field>
              <Field label="New password" htmlFor="new-password">
                <Input
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  aria-describedby="password-length"
                  className="w-full"
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                  disabled={busy}
                />
                <span id="password-length" className="text-xs text-kumo-subtle">
                  At least 8 characters.
                </span>
              </Field>
            </div>
            <div className="flex justify-end">
              <Button
                type="submit"
                variant="secondary"
                loading={busy}
                disabled={busy || !current || next.length < 8}
              >
                Save password
              </Button>
            </div>
          </form>
        </details>
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
      </div>
    </section>
  );
}

const CONTENT_LANGUAGE_OPTIONS: Array<[string, string]> = [
  ["en", "English"],
  ["zh-Hans", "简体中文"],
  ["zh-Hant", "繁體中文"],
  ["ja", "日本語"],
  ["ko", "한국어"],
  ["es", "Español"],
  ["fr", "Français"],
  ["de", "Deutsch"],
  ["pt", "Português"]
];
const NO_LANGUAGE = "none";

function WorkspaceSection() {
  const [params] = useSearchParams();
  const { data, error } = useWorkspaceSettings();
  const { data: me } = useMe();
  const update = useUpdateWorkspaceSettings();
  const [zone, setZone] = useState<string>();
  const [language, setLanguage] = useState<string>();
  const canManage = me !== undefined && me?.role !== "member";
  const zones = useMemo(() => {
    const list = Intl.supportedValuesOf?.("timeZone") ?? [];
    return list.length ? ["UTC", ...list.filter((tz) => tz !== "UTC")] : [];
  }, []);
  const members = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (params.get("section") === "members") members.current?.scrollIntoView?.();
  }, [params, data]);
  const currentLanguage = data?.contentLanguage ?? NO_LANGUAGE;
  const zoneChanged = zone !== undefined && (zone !== data?.timezone || !data.timezoneSet);
  const languageChanged = language !== undefined && language !== currentLanguage;
  const changed = zoneChanged || languageChanged;
  const suggestion = data?.timezoneSet === false ? browserTimezone() : null;

  function save(e: FormEvent) {
    e.preventDefault();
    if (!changed || !canManage || update.isPending) return;
    update.mutate(
      {
        ...(zoneChanged && { timezone: zone }),
        ...(languageChanged && { contentLanguage: language === NO_LANGUAGE ? null : language })
      },
      {
        onSuccess: () => {
          setZone(undefined);
          setLanguage(undefined);
        }
      }
    );
  }

  return (
    <>
      {error && <Notice tone="error">{errorText(error)}</Notice>}
      {data && (
        <form onSubmit={save} className={cn(CARD, "divide-y divide-kumo-line px-5")}>
          <div className="grid items-center gap-3 py-5 @2xl:grid-cols-2">
            <div>
              <label className="font-medium" htmlFor="workspace-zone">
                Timezone
              </label>
              <p className="mt-1 text-xs text-kumo-subtle">Used for recurring tasks.</p>
            </div>
            <div className="min-w-0 max-w-[360px]">
              {zones.length ? (
                <Combobox<string>
                  items={zones}
                  value={zone ?? data.timezone}
                  disabled={!canManage || update.isPending}
                  onValueChange={(v) => {
                    if (v) setZone(v);
                  }}
                >
                  <Combobox.TriggerInput
                    id="workspace-zone"
                    className="w-full"
                    placeholder="Search timezones…"
                  />
                  <Combobox.Content>
                    <Combobox.List>
                      {(tz) => (
                        <Combobox.Item key={tz} value={tz}>
                          {tz}
                        </Combobox.Item>
                      )}
                    </Combobox.List>
                    <Combobox.Empty>No matching timezone</Combobox.Empty>
                  </Combobox.Content>
                </Combobox>
              ) : (
                <Input
                  id="workspace-zone"
                  value={zone ?? data.timezone}
                  className="w-full"
                  disabled={!canManage || update.isPending}
                  onChange={(e) => setZone(e.target.value)}
                />
              )}
              {canManage && suggestion && zone === undefined && (
                <button
                  type="button"
                  className="mt-2 text-xs text-kumo-link"
                  onClick={() => setZone(suggestion)}
                >
                  Use browser timezone: {suggestion}
                </button>
              )}
            </div>
          </div>
          <div className="grid items-center gap-3 py-5 @2xl:grid-cols-2">
            <div>
              <div className="font-medium">Content language</div>
              <p className="mt-1 text-xs text-kumo-subtle">
                Applies to new agent entries, not the interface.
              </p>
            </div>
            <SelectField
              aria-label="Content language"
              value={language ?? currentLanguage}
              disabled={!canManage || update.isPending}
              onChange={setLanguage}
              className="max-w-60"
              options={[
                { value: NO_LANGUAGE, label: "Agent decides" },
                ...CONTENT_LANGUAGE_OPTIONS.map(([value, label]) => ({ value, label }))
              ]}
            />
          </div>
          {changed && (
            <div className="flex justify-end py-3">
              <Button type="submit" variant="primary" disabled={update.isPending || zone === ""}>
                Save changes
              </Button>
            </div>
          )}
          {update.isSuccess && !changed && (
            <p className="py-3 text-sm text-kumo-success" role="status">
              Workspace settings saved.
            </p>
          )}
          {update.error && <Notice tone="error">{errorText(update.error)}</Notice>}
          {!canManage && (
            <p className="py-3 text-sm text-kumo-subtle">Only owners and admins can change these settings.</p>
          )}
        </form>
      )}
      <div ref={members}>
        <MembersSection />
      </div>
    </>
  );
}

function EmbeddingSection() {
  const { data: me } = useMe();
  // null is an instance without accounts, where everyone acts as the owner.
  const isOwner = me === null || me?.role === "owner";
  const { data, isLoading, error } = useEmbeddingSettings(isOwner);
  const update = useUpdateEmbeddingSettings();
  const backfill = useBackfillEmbeddings();
  const reindex = useReindexEmbeddings();
  const [enabled, setEnabled] = useState(true);
  const [presetId, setPresetId] = useState<EmbeddingPresetId>("openai");
  const [model, setModel] = useState("text-embedding-3-small");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [indexMessage, setIndexMessage] = useState<string | null>(null);
  // Set when a save changed the model while vectors from the old one exist.
  const [rebuildSuggested, setRebuildSuggested] = useState(false);
  const modelId = useId();
  const baseUrlId = useId();
  const apiKeyId = useId();
  const datalistId = useId();

  const savedPresetId = data ? presetFor(data.provider, data.baseUrl) : "openai";

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setPresetId(presetFor(data.provider, data.baseUrl));
    setModel(data.model);
    setBaseUrl(data.baseUrl ?? "");
    setApiKey("");
    setClearKey(false);
  }, [data?.enabled, data?.provider, data?.model, data?.baseUrl]);

  const preset = presetById(presetId);
  const provider = preset.provider;
  const compatible = provider === "openai_compatible";

  function onPresetChange(next: EmbeddingPresetId) {
    setPresetId(next);
    if (data && next === savedPresetId) {
      setModel(data.model);
      setBaseUrl(data.baseUrl ?? "");
      return;
    }
    const chosen = presetById(next);
    setModel(chosen.models[0]?.id ?? "");
    setBaseUrl(chosen.baseUrl ?? "");
  }

  function onSave(e: FormEvent) {
    e.preventDefault();
    if (!data) return;
    setMessage(null);
    const trimmedKey = provider === "local" ? "" : apiKey.trim();
    const nextModel = model.trim();
    const input = {
      enabled,
      provider,
      model: nextModel,
      baseUrl: compatible ? baseUrl.trim() || null : null,
      ...(trimmedKey ? { apiKey: trimmedKey } : clearKey ? { apiKey: null } : {})
    };
    const modelChanged = provider !== data.provider || nextModel !== data.model;
    const hadVectors = data.embeddedCount > 0;
    update.mutate(input, {
      onSuccess: () => {
        setApiKey("");
        setClearKey(false);
        setMessage("Search settings saved.");
        if (modelChanged && hadVectors) setRebuildSuggested(true);
      }
    });
  }

  function onBackfill() {
    setIndexMessage(null);
    const requested = Math.min(data?.missingCount ?? MAX_EMBEDDING_BACKFILL, MAX_EMBEDDING_BACKFILL);
    backfill.mutate(requested, {
      onSuccess: (result) =>
        setIndexMessage(`Added ${result.enqueued} to the queue. ${result.pendingCount} pending.`)
    });
  }

  function onRebuild() {
    if (
      !confirm(
        "Rebuild the search index? Every stored vector is cleared and all notes and tasks are embedded again with the current model. Search uses keywords only until that finishes."
      )
    ) {
      return;
    }
    setIndexMessage(null);
    reindex.mutate(undefined, {
      onSuccess: (result) => {
        setRebuildSuggested(false);
        setIndexMessage(`Cleared ${result.cleared} vectors and queued ${result.enqueued} for embedding.`);
      }
    });
  }

  const embeddedPercent =
    data && data.totalCount > 0 ? Math.round((data.embeddedCount / data.totalCount) * 100) : 0;
  const canBackfill = Boolean(data?.effectiveEnabled && data.missingCount > 0);
  if (me === undefined || isLoading) return <Loader />;
  if (!isOwner) {
    return (
      <div className={cn(CARD, "p-5 text-sm text-kumo-subtle")}>
        Only the owner can view and change search settings. They decide where note and task text is
        sent for semantic search.
      </div>
    );
  }
  if (!data) return <Notice tone="error">{errorText(error)}</Notice>;
  const status = statusText(data);
  const savedEndpoint = data.provider === "openai_compatible" ? (data.baseUrl ?? "") : null;
  const nextEndpoint = compatible ? baseUrl.trim() : null;
  const keyWillClear =
    provider !== "local" &&
    data.settingsApiKeyConfigured &&
    savedEndpoint !== nextEndpoint &&
    !apiKey.trim();
  const changed =
    enabled !== data.enabled ||
    provider !== data.provider ||
    model.trim() !== data.model ||
    (compatible && baseUrl.trim() !== (data.baseUrl ?? "")) ||
    (provider !== "local" && (Boolean(apiKey.trim()) || clearKey));
  const localModelInvalid = provider === "local" && model.trim() !== "" && !isValidLocalModelId(model.trim());
  const hint = compatibilityHint(preset, model);

  return (
    <>
      <form onSubmit={onSave} className={cn(CARD, "p-5")}>
        <fieldset disabled={update.isPending} className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Switch
              label="Semantic search"
              checked={enabled}
              onCheckedChange={setEnabled}
              // Kumo's default Switch hard-codes a blue checked track; repaint it in the brand color.
              className={cn(
                enabled &&
                  "bg-kumo-brand ring-kumo-brand-hover dark:bg-kumo-brand dark:ring-kumo-brand dark:[&>div]:bg-neutral-100"
              )}
            />

            <span
              className={cn(
                "text-sm font-medium",
                !changed && data.effectiveEnabled ? "text-kumo-success" : "text-kumo-subtle"
              )}
            >
              {changed ? "Unsaved changes" : status}
            </span>
          </div>
          <div className="grid gap-3 @2xl:grid-cols-2">
            <Field label="Provider">
              <Select<EmbeddingPresetId>
                aria-label="Provider"
                value={presetId}
                onValueChange={(v) => {
                  if (v !== null) onPresetChange(v);
                }}
                renderValue={(v) => presetById(v).label}
                className="w-full"
              >
                {EMBEDDING_PRESETS.map((option) => (
                  <Select.Option key={option.id} value={option.id} className="py-1 text-sm">
                    {option.label}
                  </Select.Option>
                ))}
              </Select>
            </Field>

            <Field label="Model" htmlFor={modelId}>
              <Input
                id={modelId}
                className="w-full font-mono"
                list={datalistId}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={preset.models[0]?.id ?? "model-name"}
              />
              <datalist id={datalistId}>
                {preset.models.map((option) => (
                  <option key={option.id} value={option.id} label={option.hint} />
                ))}
              </datalist>
            </Field>
          </div>
          {localModelInvalid ? (
            <p className="text-xs text-kumo-danger" role="alert">
              Use a Hugging Face model id of the form org/model, for example
              Xenova/paraphrase-multilingual-MiniLM-L12-v2.
            </p>
          ) : (
            <p className="text-xs text-kumo-subtle" data-testid="embedding-compatibility">
              {hint ? (
                <>
                  <span className="font-medium text-kumo-default">{hint}</span>
                  {" · "}
                </>
              ) : null}
              The index stores {VECTOR_DIMENSIONS}-dimension vectors. Models that output{" "}
              {VECTOR_DIMENSIONS} dimensions are used as is; longer Matryoshka (MRL) vectors are
              shortened to {VECTOR_DIMENSIONS}; anything else is refused.
            </p>
          )}
          {preset.models.length > 0 && (
            <ul className="flex flex-wrap gap-1.5" aria-label="Suggested models">
              {preset.models.map((option) => (
                <li key={option.id}>
                  <button
                    type="button"
                    onClick={() => setModel(option.id)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-xxs",
                      model.trim() === option.id
                        ? "border-kumo-brand text-kumo-default"
                        : "border-kumo-line text-kumo-subtle hover:text-kumo-default"
                    )}
                  >
                    <span className="font-mono">{option.id}</span> · {option.hint}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {preset.note && <p className="text-xs text-kumo-subtle">{preset.note}</p>}

          {compatible && (
            <Field label="Base URL" htmlFor={baseUrlId}>
              <Input
                id={baseUrlId}
                className="w-full font-mono"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={preset.baseUrl ?? "https://api.example.com/v1"}
              />
            </Field>
          )}

          {provider !== "local" && (
            <Field label="API key" htmlFor={apiKeyId}>
              <SensitiveInput
                id={apiKeyId}
                className="font-mono"
                value={apiKey}
                onValueChange={(v) => {
                  setApiKey(v);
                  if (v) setClearKey(false);
                }}
                placeholder={
                  data?.apiKeyConfigured
                    ? `Configured (${data.apiKeySource ?? "unknown"}${data.apiKeyPreview ? ` · ${data.apiKeyPreview}` : ""})`
                    : preset.keyOptional
                      ? "Optional"
                      : "sk-..."
                }
              />
              {keyWillClear && (
                <p className="text-xs text-kumo-warning" role="status">
                  The stored key was saved for the current endpoint and will be cleared.{" "}
                  {preset.keyOptional
                    ? "Enter a new key if this endpoint needs one."
                    : "Enter the key for the new one."}
                </p>
              )}
              <div className="flex items-center justify-between gap-3 text-xxs text-kumo-subtle">
                <span>
                  {preset.keyOptional
                    ? "Optional for this endpoint. Stored on the server, never displayed again."
                    : "Stored on the server, never displayed again."}
                </span>
                {data?.settingsApiKeyConfigured && (
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5">
                    <Checkbox
                      checked={clearKey}
                      onCheckedChange={(checked) => {
                        setClearKey(checked);
                        if (checked) setApiKey("");
                      }}
                    />
                    Clear stored key
                  </label>
                )}
              </div>
            </Field>
          )}

          {!changed && message && <Notice tone="info">{message}</Notice>}
          {update.error && <Notice tone="error">{errorText(update.error)}</Notice>}

          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              icon={<CheckIcon size={12} weight="bold" />}
              disabled={!changed || update.isPending || model.trim().length === 0 || localModelInvalid}
            >
              {update.isPending ? "Saving..." : "Save changes"}
            </Button>
          </div>
        </fieldset>
      </form>
      {rebuildSuggested && !changed && data.effectiveEnabled && data.embeddedCount > 0 && (
        <Notice tone="warning">
          The model changed, but the {data.embeddedCount} stored vectors came from the previous one and
          will not match new searches. Click <strong>Rebuild index</strong> below to embed everything
          again with {data.model}.
        </Notice>
      )}
      {data.effectiveEnabled && (
        <section className={cn(CARD, "space-y-4 p-5")}>
          <h2 className="text-lg font-semibold">Search index</h2>
          <Meter label={`${data.embeddedCount} of ${data.totalCount} indexed`} value={embeddedPercent} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-kumo-subtle">
              {data.missingCount} missing · {data.pendingCount} queued
            </span>
            <div className="flex flex-wrap gap-2">
              {canBackfill && (
                <Button icon={<ArrowsClockwiseIcon />} disabled={backfill.isPending} onClick={onBackfill}>
                  Backfill missing
                </Button>
              )}
              <Button
                icon={<ArrowsClockwiseIcon />}
                variant={rebuildSuggested ? "primary" : "secondary"}
                disabled={reindex.isPending || data.totalCount === 0}
                onClick={onRebuild}
              >
                {reindex.isPending ? "Rebuilding..." : "Rebuild index"}
              </Button>
            </div>
          </div>
          {indexMessage && <Notice tone="info">{indexMessage}</Notice>}
          {backfill.error && <Notice tone="error">{errorText(backfill.error)}</Notice>}
          {reindex.error && <Notice tone="error">{errorText(reindex.error)}</Notice>}
        </section>
      )}
    </>
  );
}

function statusText(data: EmbeddingSettings): string {
  if (!data.effectiveEnabled) return statusReasonText(data.statusReason);
  if (data.modelStatus === "installing") return "Installing local runtime...";
  if (data.modelStatus === "loading") return "Downloading model...";
  if (data.modelStatus === "failed") return "Model failed to load; retrying";
  return "Active";
}

function statusReasonText(reason: EmbeddingStatusReason): string {
  switch (reason) {
    case "ready":
      return "ready";
    case "disabled":
      return "Disabled";
    case "missing_api_key":
      return "Needs API key";
    case "missing_base_url":
      return "Needs base URL";
    case "blocked_base_url":
      return "Base URL not allowed (private address)";
    case "invalid_model":
      return "Model id not valid";
    case "injected":
      return "using injected test embedder";
    case "not_loaded":
      return "configuration not loaded yet";
  }
}

// ----------------------------------------------------------------------------

function TokensSection() {
  const { data: tokens, isLoading: tokensLoading } = useTokens();
  const { data: me, isLoading: meLoading } = useMe();
  const { data: members } = useMembers();
  const create = useCreateToken();
  const revoke = useRevokeToken();
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<CreatedToken | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  function onCreate(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || create.isPending) return;
    create.mutate(name.trim(), {
      onSuccess: (token) => {
        setFresh(token);
        setName("");
      }
    });
  }

  // An owner or admin is sent every member's tokens. Without accounts there is
  // nobody else, and every token is the visitor's own.
  const isLoading = tokensLoading || meLoading;
  const mine = tokens?.filter((t) => !me || t.userId === me.id) ?? [];
  const others = tokens?.filter((t) => me && t.userId !== me.id) ?? [];
  const ownerName = (t: Token) => members?.find((m) => m.id === t.userId)?.name ?? "Unknown member";

  async function onRevoke(t: Token, owner?: string) {
    if (deletingId) return;
    const connectedApp = t.kind === "oauth";
    const whose = owner ? ` of ${owner}` : "";
    const question = connectedApp
      ? `Disconnect "${t.name}"${whose}? The app is signed out at once and has to connect again.`
      : `Revoke token "${t.name}"${whose}? Any client using it stops working.`;
    if (!confirm(question)) return;
    setDeletingId(t.id);
    setDeleteError(null);
    try {
      await revoke.mutateAsync(t.id);
      if (fresh?.id === t.id) setFresh(null);
    } catch (err) {
      setDeleteError(`Could not revoke "${t.name}": ${errorText(err)}`);
    } finally {
      setDeletingId((cur) => (cur === t.id ? null : cur));
    }
  }

  return (
    <>
      <p className="text-sm text-kumo-subtle">
        Tokens have your permissions. New tokens are shown only once. Apps you connected by signing in
        are listed here too, and can be disconnected.
      </p>
      {fresh && <OneTimeValue kind="token" value={fresh.plaintext} onDone={() => setFresh(null)} />}

      {deleteError && <Notice tone="error">{deleteError}</Notice>}
      {create.error && <Notice tone="error">{errorText(create.error)}</Notice>}

      <div className="space-y-1.5">
        <form onSubmit={onCreate} className="flex flex-col gap-2 @md:flex-row">
          <Input
            aria-label="Token name"
            className="w-full @md:max-w-xs"
            placeholder="Token name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            type="submit"
            variant="primary"
            icon={<PlusIcon size={12} weight="bold" />}
            disabled={!name.trim() || create.isPending}
          >
            {create.isPending ? "Generating…" : "Generate"}
          </Button>
        </form>
      </div>

      <div className={cn(CARD, "divide-y divide-kumo-hairline overflow-hidden")}>
        {isLoading && (
          <div className="flex items-center gap-2 p-3 text-xs text-kumo-subtle">
            <Loader size={12} /> Loading…
          </div>
        )}
        {!isLoading && mine.length === 0 && (
          <div className="p-4 text-center text-xs text-kumo-placeholder">No tokens yet.</div>
        )}
        {!isLoading &&
          mine.map((t) => (
            <TokenRow key={t.id} token={t} deletingId={deletingId} onRevoke={() => onRevoke(t)} />
          ))}
      </div>

      {!isLoading && others.length > 0 && (
        <section aria-labelledby="other-members-tokens" className="space-y-2">
          <h2
            id="other-members-tokens"
            className="text-xxs font-medium tracking-wider text-kumo-subtle uppercase"
          >
            Other members
          </h2>
          <p className="text-sm text-kumo-subtle">
            These belong to other people. You see them because you are an owner or admin, so that you can
            revoke one that leaked. The token itself is never shown, only its name and first characters.
          </p>
          <div className={cn(CARD, "divide-y divide-kumo-hairline overflow-hidden")}>
            {others.map((t) => {
              const owner = ownerName(t);
              return (
                <TokenRow
                  key={t.id}
                  token={t}
                  owner={owner}
                  deletingId={deletingId}
                  onRevoke={() => onRevoke(t, owner)}
                />
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}

function TokenRow({
  token: t,
  owner,
  deletingId,
  onRevoke
}: {
  token: Token;
  /** Set when the token is somebody else's. */
  owner?: string;
  deletingId: string | null;
  onRevoke: () => void;
}) {
  const connectedApp = t.kind === "oauth";
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-kumo-default">{t.name}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xxs text-kumo-subtle">
          {owner && <span className="text-kumo-default">{owner}</span>}
          {connectedApp ? (
            <span>connected app</span>
          ) : (
            <code className="font-mono text-kumo-placeholder">{t.prefix}…</code>
          )}
          <span>
            created <Timestamp value={t.createdAt} />
          </span>
          <span>
            {t.lastUsedAt ? (
              <>
                used <Timestamp value={t.lastUsedAt} />
              </>
            ) : (
              "never used"
            )}
          </span>
        </div>
      </div>
      <Button
        variant="ghost"
        shape="square"
        icon={<TrashIcon size={14} />}
        title={deletingId === t.id ? "Revoking" : connectedApp ? "Disconnect" : "Revoke"}
        loading={deletingId === t.id}
        disabled={deletingId !== null}
        className="shrink-0 text-kumo-subtle hover:text-kumo-danger"
        onClick={onRevoke}
      />
    </div>
  );
}
