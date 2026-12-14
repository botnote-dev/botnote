import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { useSidebar } from "@cloudflare/kumo/components/sidebar";
import {
  DesktopIcon,
  ListIcon,
  MagnifyingGlassIcon,
  MoonIcon,
  PlusIcon,
  SidebarSimpleIcon,
  SignOutIcon,
  SunIcon,
  UserCircleIcon,
  type Icon
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api } from "../api/client";
import { useNotificationCount } from "../api/hooks";
import { useColorMode } from "../hooks/useColorMode";
import { COLOR_MODES, type ColorMode } from "../lib/colorMode";
import { MOD_KEY } from "../lib/modKey";
import { useModals } from "../state/modals";
import { BrandLink } from "./BrandLink";

const COLOR_MODE_OPTIONS: Record<ColorMode, { label: string; icon: Icon }> = {
  light: { label: "Light", icon: SunIcon },
  dark: { label: "Dark", icon: MoonIcon },
  system: { label: "System", icon: DesktopIcon }
};

export function TopBar() {
  const { open } = useModals();
  const navigate = useNavigate();
  const { isMobile, open: sidebarOpen, toggleSidebar } = useSidebar();
  // Logging out ends a browser session; a request that got in without one has nothing to end.
  const { data: who } = useQuery({ queryKey: ["whoami"], queryFn: api.whoami });
  const hasSession = who?.via === "cookie";
  const { data: inbox } = useNotificationCount(Boolean(who?.user));
  const unread = inbox?.unread ?? 0;

  async function onLogout() {
    try {
      await api.logout();
    } catch {
      // ignore; either way send the user to /login
    }
    navigate("/login", { replace: true });
  }

  return (
    <header className="app-toolbar flex h-12 shrink-0 items-center justify-between gap-2 border-b border-kumo-line bg-kumo-base px-2 sm:px-3">
      <div className="flex min-w-0 items-center gap-2">
        {isMobile ? (
          <span className="relative">
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={<ListIcon size={18} />}
              aria-label={unread > 0 ? `Open navigation, ${unread} unread in Inbox` : "Open navigation"}
              onClick={toggleSidebar}
            />
            {unread > 0 && (
              <span
                aria-hidden
                className={`pointer-events-none absolute right-1 top-1 size-2 rounded-full ring-2 ring-kumo-base ${
                  inbox?.decisions ? "bg-kumo-warning" : "bg-kumo-brand"
                }`}
              />
            )}
          </span>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={<SidebarSimpleIcon size={18} />}
            title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            className="text-kumo-subtle"
            onClick={toggleSidebar}
          />
        )}
        {(isMobile || !sidebarOpen) && <BrandLink />}
      </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          icon={<MagnifyingGlassIcon size={14} className="text-kumo-subtle" />}
          className="max-sm:justify-center md:min-w-[220px]"
          onClick={() => open({ kind: "search" })}
        >
          <span className="sr-only sm:not-sr-only sm:flex-1 sm:text-left sm:text-kumo-subtle">Search…</span>
          <kbd className="hidden md:inline-flex">{MOD_KEY}K</kbd>
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon={<PlusIcon size={14} weight="bold" />}
          className="max-sm:justify-center"
          onClick={() => open({ kind: "quick-create" })}
        >
          <span className="sr-only sm:not-sr-only">New</span>
        </Button>
        <ColorModeMenu mobile={isMobile} logout={hasSession ? onLogout : undefined} />
        {!isMobile && hasSession && (
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={<SignOutIcon size={16} />}
            title="Log out"
            className="text-kumo-subtle hover:text-kumo-danger"
            onClick={onLogout}
          />
        )}
      </div>
    </header>
  );
}

function ColorModeMenu({ mobile, logout }: { mobile: boolean; logout?: () => void }) {
  const navigate = useNavigate();
  const [mode, setMode] = useColorMode();
  const CurrentIcon = COLOR_MODE_OPTIONS[mode].icon;
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={mobile ? <UserCircleIcon size={21} /> : <CurrentIcon size={16} />}
            aria-label={mobile ? "Account and theme" : `Theme: ${COLOR_MODE_OPTIONS[mode].label}`}
            className="text-kumo-subtle"
          />
        }
      />
      <DropdownMenu.Content align="end" className="w-44">
        {mobile && (
          <>
            <DropdownMenu.Item onClick={() => navigate("/settings/account")}>Account</DropdownMenu.Item>
            <DropdownMenu.Separator />
          </>
        )}
        <DropdownMenu.RadioGroup value={mode} onValueChange={(v) => setMode(v as ColorMode)}>
          {COLOR_MODES.map((m) => {
            const { label, icon: ModeIcon } = COLOR_MODE_OPTIONS[m];
            return (
              <DropdownMenu.RadioItem key={m} value={m} className="gap-2">
                <ModeIcon size={14} className="text-kumo-subtle" />
                {label}
                <DropdownMenu.RadioItemIndicator />
              </DropdownMenu.RadioItem>
            );
          })}
        </DropdownMenu.RadioGroup>
        {mobile && logout && (
          <>
            <DropdownMenu.Separator />
            <DropdownMenu.Item onClick={logout}>Log out</DropdownMenu.Item>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
