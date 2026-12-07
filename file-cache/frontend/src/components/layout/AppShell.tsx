import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  BoltIcon,
  ChartIcon,
  DatabaseIcon,
  FilesIcon,
  GaugeIcon,
  ListIcon,
  LogoutIcon,
  ShieldIcon,
} from "@/components/icons";
import { useAuthStore } from "@/stores/auth-store";

const NAV = [
  { to: "/", label: "Dashboard", Icon: GaugeIcon, admin: false },
  { to: "/objects", label: "Objects", Icon: FilesIcon, admin: false },
  { to: "/reads", label: "Reads", Icon: ListIcon, admin: false },
  { to: "/policies", label: "Policies", Icon: ChartIcon, admin: false },
  { to: "/chaos", label: "Origin chaos", Icon: BoltIcon, admin: true },
  {
    to: "/namespaces",
    label: "Namespaces & ACLs",
    Icon: ShieldIcon,
    admin: false,
  },
] as const;

/** The document scrolls (full-page screenshots see everything); the sidebar is sticky. */
export function AppShell({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const link =
    "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 hover:text-white";
  return (
    <div className="flex min-h-screen">
      {/* Full-height column so full-page screenshots keep the sidebar; the nav inside it is sticky. */}
      <div className="w-56 shrink-0 bg-slate-900">
        <nav
          className="sticky top-0 flex h-screen flex-col px-3 py-4"
          aria-label="Main"
        >
          <div className="mb-6 flex items-center gap-2 px-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-600 text-white">
              <DatabaseIcon className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-white">File Cache</div>
              <div className="text-[11px] text-slate-400">
                {user?.role === "admin" ? "Operator console" : user?.tenant}
              </div>
            </div>
          </div>
          <div className="space-y-1">
            {NAV.filter((n) => !n.admin || user?.role === "admin").map(
              ({ to, label, Icon }) => (
                <Link
                  key={to}
                  to={to}
                  className={link}
                  activeOptions={{ exact: to === "/" }}
                  activeProps={{
                    className: `${link} !bg-slate-800 !text-white`,
                  }}
                >
                  <Icon className="h-4 w-4" />{" "}
                  <span className="flex-1">{label}</span>
                </Link>
              ),
            )}
          </div>
          <div className="flex-1" />
          <div className="flex items-center justify-between rounded-md px-3 py-2 text-sm text-slate-300">
            <div>
              <div className="font-medium text-white">{user?.displayName}</div>
              <div className="text-xs text-slate-400">
                {user?.username} ·{" "}
                {user?.role === "admin" ? "admin" : user?.tenant}
              </div>
            </div>
            <button
              type="button"
              className="rounded p-1.5 hover:bg-slate-800"
              onClick={() => void logout()}
              title="Sign out"
            >
              <LogoutIcon className="h-4 w-4" />
            </button>
          </div>
        </nav>
      </div>
      <main className="min-w-0 flex-1 bg-slate-50">{children}</main>
    </div>
  );
}
