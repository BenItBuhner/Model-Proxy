"use client";

import { Logo } from "./logo";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  getMe,
  getHealth,
  logout as logoutRequest,
  type HealthDetailed,
  type PrincipalInfo,
} from "@/lib/endpoints";
import {
  Activity,
  BookOpen,
  Boxes,
  Layers,
  FlaskConical,
  KeyRound,
  LogOut,
  Mail,
  Menu,
  Monitor,
  Moon,
  Network,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { StatusDot } from "@/components/ui/badge";
import { formatUptime } from "@/lib/format";
import { cn } from "@/lib/utils";

interface NavItem {
  label: string;
  href: string;
  audience: "admin" | "user" | "all";
  icon: LucideIcon;
  group: "personal" | "admin";
}

const THEME_STORAGE_KEY = "model-proxy.theme";
const THEME_OPTIONS = ["light", "dark", "system"] as const;

type ThemePreference = (typeof THEME_OPTIONS)[number];
type ResolvedTheme = Exclude<ThemePreference, "system">;

const NAV: NavItem[] = [
  { label: "Account", href: "/account", audience: "all", icon: KeyRound, group: "personal" },
  { label: "Usage", href: "/usage", audience: "all", icon: Activity, group: "personal" },
  {
    label: "Subscriptions",
    href: "/subscriptions",
    audience: "all",
    icon: Layers,
    group: "personal",
  },
  { label: "Docs", href: "/docs", audience: "user", icon: BookOpen, group: "personal" },
  { label: "Models", href: "/models", audience: "admin", icon: Boxes, group: "admin" },
  { label: "Providers", href: "/providers", audience: "admin", icon: Server, group: "admin" },
  {
    label: "Config",
    href: "/config",
    audience: "admin",
    icon: SlidersHorizontal,
    group: "admin",
  },
  { label: "Privacy", href: "/privacy", audience: "admin", icon: ShieldCheck, group: "admin" },
  {
    label: "Test environment",
    href: "/test-environment",
    audience: "admin",
    icon: FlaskConical,
    group: "admin",
  },
  { label: "MP Connect", href: "/connect", audience: "admin", icon: Network, group: "admin" },
  { label: "Proxies", href: "/proxies", audience: "admin", icon: Network, group: "admin" },
  { label: "Users", href: "/users", audience: "admin", icon: Users, group: "admin" },
  { label: "Invites", href: "/invites", audience: "admin", icon: Mail, group: "admin" },
];

function isNavActive(pathname: string, item: NavItem): boolean {
  if (item.href === "/") {
    return pathname === "/";
  }
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function isThemePreference(value: string | null): value is ThemePreference {
  return value !== null && (THEME_OPTIONS as readonly string[]).includes(value);
}

function readStoredThemePreference(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(value) ? value : "system";
  } catch {
    return "system";
  }
}

function storeThemePreference(value: ThemePreference): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, value);
  } catch {
    // Ignore storage failures; the active theme still applies for this tab.
  }
}

function getSystemTheme(): ResolvedTheme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyThemePreference(preference: ThemePreference): void {
  const resolved = preference === "system" ? getSystemTheme() : preference;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

export function AppShell({ children }: { children: React.ReactNode }): React.ReactElement {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const [health, setHealth] = useState<HealthDetailed | undefined>(undefined);
  const [healthErr, setHealthErr] = useState<string | undefined>(undefined);
  const [principal, setPrincipal] = useState<PrincipalInfo | undefined>(undefined);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [themePreference, setThemePreference] = useState<ThemePreference | undefined>(undefined);
  const mobileDialogRef = useRef<HTMLElement>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const closedByNavigationRef = useRef(false);
  const backgroundRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const me = await getMe();
        const detail = await getHealth();
        if (!cancelled) setPrincipal(me.principal);
        if (!cancelled) {
          setHealth(detail);
          setHealthErr(undefined);
        }
      } catch (err) {
        if (!cancelled) setHealthErr((err as Error).message);
      }
    };
    load();
    const id = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    // Navigation closes the drawer; focus then belongs to the new page, not
    // the trigger that opened the drawer.
    closedByNavigationRef.current = true;
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileNavOpen) return;

    const previousOverflow = document.body.style.overflow;
    closedByNavigationRef.current = false;
    // React 18 does not forward the `inert` prop, so set the attribute directly.
    const background = backgroundRef.current;
    background?.setAttribute("inert", "");
    const dialog = mobileDialogRef.current;
    const trigger = mobileTriggerRef.current;
    const focusableSelector = [
      "a[href]",
      "button:not([disabled])",
      "input:not([disabled])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      "[tabindex]:not([tabindex='-1'])",
    ].join(",");
    const focusableElements = (): HTMLElement[] =>
      dialog === null ? [] : Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector));
    const initialFocus = dialog?.querySelector<HTMLElement>("[data-mobile-nav-initial-focus]");
    (initialFocus ?? focusableElements()[0] ?? dialog)?.focus();

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileNavOpen(false);
        return;
      }
      if (event.key !== "Tab" || dialog === null) return;

      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first?.focus();
      }
    };

    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
      background?.removeAttribute("inert");
      const restoreTarget = restoreFocusRef.current ?? trigger;
      restoreFocusRef.current = null;
      if (!closedByNavigationRef.current && restoreTarget?.isConnected) restoreTarget.focus();
    };
  }, [mobileNavOpen]);

  useEffect(() => {
    setThemePreference(readStoredThemePreference());
  }, []);

  useEffect(() => {
    if (themePreference === undefined) return;

    applyThemePreference(themePreference);
    storeThemePreference(themePreference);

    if (themePreference !== "system") return;

    const media = window.matchMedia("(prefers-color-scheme: light)");
    const handleSystemThemeChange = (): void => applyThemePreference("system");

    media.addEventListener("change", handleSystemThemeChange);
    return () => media.removeEventListener("change", handleSystemThemeChange);
  }, [themePreference]);

  const handleLogout = async (): Promise<void> => {
    try {
      await logoutRequest();
    } catch {
      // ignore
    }
    // signed_out tells the Clerk sign-in (hosted profile) to end its session too.
    router.replace("/login?signed_out=1");
  };

  return (
    <div className="min-h-screen">
      <MobileSiderail
        dialogRef={mobileDialogRef}
        health={health}
        healthErr={healthErr}
        isOpen={mobileNavOpen}
        onClose={() => setMobileNavOpen(false)}
        onLogout={handleLogout}
        onThemePreferenceChange={setThemePreference}
        pathname={pathname}
        principal={principal}
        themePreference={themePreference ?? "system"}
      />
      <div ref={backgroundRef}>
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-56 flex-col border-r border-ink-500 bg-ink-850 lg:flex">
          <SideRailContent
            health={health}
            healthErr={healthErr}
            onLogout={handleLogout}
            onThemePreferenceChange={setThemePreference}
            pathname={pathname}
            principal={principal}
            themePreference={themePreference ?? "system"}
          />
        </aside>
        <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b border-ink-500 bg-ink-900/90 px-4 backdrop-blur lg:hidden">
          <BrandMark />
          <button
            ref={mobileTriggerRef}
            type="button"
            aria-controls="mobile-siderail"
            aria-expanded={mobileNavOpen}
            aria-label="Open navigation"
            onClick={() => {
              restoreFocusRef.current = document.activeElement as HTMLElement | null;
              setMobileNavOpen(true);
            }}
            className="inline-flex h-9 w-9 items-center justify-center rounded-md text-bone-500 transition-colors hover:bg-ink-700 hover:text-bone-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40"
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>
        <main className="min-w-0 lg:pl-56">
          <div className="mx-auto w-full max-w-[1140px] animate-flicker-in px-4 py-6 sm:px-6 lg:px-12 lg:py-12">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

function MobileSiderail({
  dialogRef,
  health,
  healthErr,
  isOpen,
  onClose,
  onLogout,
  onThemePreferenceChange,
  pathname,
  principal,
  themePreference,
}: {
  dialogRef: React.RefObject<HTMLElement>;
  health: HealthDetailed | undefined;
  healthErr: string | undefined;
  isOpen: boolean;
  onClose: () => void;
  onLogout: () => void;
  onThemePreferenceChange: (next: ThemePreference) => void;
  pathname: string;
  principal: PrincipalInfo | undefined;
  themePreference: ThemePreference;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "fixed inset-0 z-50 lg:hidden",
        isOpen ? "pointer-events-auto" : "pointer-events-none",
      )}
      aria-hidden={!isOpen}
      inert={isOpen ? undefined : true}
    >
      <button
        type="button"
        aria-label="Close navigation"
        onClick={onClose}
        className={cn(
          "absolute inset-0 bg-black/40 transition-opacity duration-200",
          isOpen ? "opacity-100" : "opacity-0",
        )}
      />
      <aside
        ref={dialogRef}
        id="mobile-siderail"
        role="dialog"
        aria-label="Navigation menu"
        aria-modal={isOpen ? true : undefined}
        tabIndex={-1}
        className={cn(
          "absolute left-0 top-0 flex h-dvh w-[min(17rem,calc(100vw-3rem))] flex-col border-r border-ink-500 bg-ink-850 transition-transform duration-200 ease-out",
          isOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full",
        )}
      >
        <SideRailContent
          action={
            <button
              type="button"
              data-mobile-nav-initial-focus
              aria-label="Close navigation"
              onClick={onClose}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-bone-500 transition-colors hover:bg-ink-700 hover:text-bone-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          }
          health={health}
          healthErr={healthErr}
          onLogout={onLogout}
          onNavigate={onClose}
          onThemePreferenceChange={onThemePreferenceChange}
          pathname={pathname}
          principal={principal}
          themePreference={themePreference}
        />
      </aside>
    </div>
  );
}

const THEME_ICONS: Record<ThemePreference, LucideIcon> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

function ThemeToggle({
  value,
  onChange,
}: {
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
}): React.ReactElement {
  return (
    <div
      className="flex items-center gap-0.5 rounded-md bg-ink-700 p-0.5"
      role="group"
      aria-label="Theme"
    >
      {THEME_OPTIONS.map((option) => {
        const active = option === value;
        const Icon = THEME_ICONS[option];
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            aria-label={`${option} theme`}
            title={`${option[0]?.toUpperCase()}${option.slice(1)} theme`}
            onClick={() => onChange(option)}
            className={cn(
              "inline-flex h-6 w-7 items-center justify-center rounded transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40",
              active ? "bg-ink-850 text-bone-900 shadow-edge" : "text-bone-300 hover:text-bone-900",
            )}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

function SideRailContent({
  action,
  health,
  healthErr,
  onLogout,
  onNavigate,
  onThemePreferenceChange,
  pathname,
  principal,
  themePreference,
}: {
  action?: React.ReactNode;
  health: HealthDetailed | undefined;
  healthErr: string | undefined;
  onLogout: () => Promise<void> | void;
  onNavigate?: () => void;
  onThemePreferenceChange: (next: ThemePreference) => void;
  pathname: string;
  principal: PrincipalInfo | undefined;
  themePreference: ThemePreference;
}): React.ReactElement {
  const handleLogoutClick = (): void => {
    onNavigate?.();
    void onLogout();
  };
  const visible = NAV.filter((item) => isVisibleNavItem(item, principal));
  const groups: Array<{ key: NavItem["group"]; label: string | undefined }> = [
    { key: "personal", label: "Workspace" },
    { key: "admin", label: "Administration" },
  ];

  return (
    <>
      <div className="flex h-20 shrink-0 items-center justify-between gap-2 px-5">
        <BrandMark />
        {action}
      </div>
      <nav className="flex-1 space-y-8 overflow-y-auto px-3 py-3" aria-label="Main">
        {groups.map((group) => {
          const items = visible.filter((item) => item.group === group.key);
          if (items.length === 0) return null;
          return (
            <div key={group.key} className="space-y-0.5">
              {group.label !== undefined ? (
                <div className="px-3 pb-2 text-xs font-medium text-bone-300">{group.label}</div>
              ) : null}
              {items.map((item) => {
                const active = isNavActive(pathname, item);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex h-9 items-center gap-3 rounded-lg px-3 text-sm transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40",
                      active
                        ? "bg-phosphor-100 font-medium text-phosphor-500"
                        : "text-bone-500 hover:bg-ink-700/60 hover:text-bone-900",
                    )}
                  >
                    <Icon
                      className={cn(
                        "h-4 w-4 shrink-0",
                        active ? "text-phosphor-500" : "text-bone-300",
                      )}
                      aria-hidden="true"
                    />
                    {item.label}
                  </Link>
                );
              })}
            </div>
          );
        })}
      </nav>
      <div className="shrink-0 space-y-4 p-4">
        <div className="flex items-center justify-between px-1">
          <span className="text-xs text-bone-300">Theme</span>
          <ThemeToggle value={themePreference} onChange={onThemePreferenceChange} />
        </div>
        <SystemStatus health={health} error={healthErr} />
        <div className="flex items-center gap-2 border-t border-ink-500 pt-4">
          <span
            aria-hidden="true"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-phosphor-100 text-sm font-semibold uppercase text-phosphor-500"
          >
            {principal?.email?.[0] ?? principal?.role?.[0]}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-bone-900">
              {principal?.email ?? "Signed in"}
            </div>
            <div className="text-xs capitalize text-bone-300">{principal?.role ?? ""}</div>
          </div>
          <button
            type="button"
            onClick={handleLogoutClick}
            aria-label="Sign out"
            title="Sign out"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-bone-300 transition-colors hover:bg-ink-700 hover:text-bone-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </>
  );
}

function isVisibleNavItem(item: NavItem, principal: PrincipalInfo | undefined): boolean {
  if (item.audience === "all") return true;
  if (principal === undefined) return false;
  const role = principal?.role;
  const isAdmin = principal?.isOwner === true || role === "owner" || role === "admin";
  return item.audience === "admin" ? isAdmin : !isAdmin;
}

export function BrandMark(): React.ReactElement {
  return (
    <Link
      href="/account"
      className="flex items-center gap-2.5 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40"
    >
      <Logo />
      <span className="text-base font-semibold tracking-tight text-bone-900">Model Proxy</span>
    </Link>
  );
}

function SystemStatus({
  health,
  error,
}: {
  health: HealthDetailed | undefined;
  error: string | undefined;
}): React.ReactElement {
  const [tone, label] =
    error !== undefined
      ? (["danger", "Proxy unreachable"] as const)
      : health === undefined
        ? (["muted", "Connecting…"] as const)
        : health.status === "healthy" || health.status === "ok"
          ? (["phosphor", "Online"] as const)
          : (["warning", `Status: ${health.status}`] as const);
  return (
    <div
      className="flex items-center gap-2 rounded-md px-1 text-xs text-bone-500"
      title={
        health === undefined
          ? undefined
          : [
              `Uptime ${formatUptime(health.uptime_seconds)}`,
              `${health.models_count} models`,
              `${health.providers_count} providers`,
              health.runtime.bun !== undefined ? `Bun ${health.runtime.bun}` : undefined,
            ]
              .filter(Boolean)
              .join(" · ")
      }
    >
      <StatusDot tone={tone} />
      <span>{label}</span>
      {health !== undefined && error === undefined ? (
        <span className="ml-auto tabular-nums text-bone-300">
          {formatUptime(health.uptime_seconds)}
        </span>
      ) : null}
    </div>
  );
}
