import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { ResourceMonitor } from "../studio/ResourceHud";
import { BookOpen, FolderCog, Layers, Loader2, LogOut, PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import { getHealth } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { Avatar } from "./Avatar";
import { LoadFailure } from "./LoadFailure";
import { ThemeToggle } from "./ThemeToggle";
import { useToast } from "./Toast";

const STORAGE_KEY = "sidebar-expanded";

/** Sidebar state survives reloads; storage can be unavailable (private mode), so fall back to expanded. */
function readExpanded(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function NavItem({ to, icon, label, expanded }: { to: string; icon: React.ReactNode; label: string; expanded: boolean }) {
  return (
    <NavLink
      to={to}
      title={expanded ? undefined : label}
      className={({ isActive }) =>
        `flex items-center gap-3 rounded-lg p-2.5 text-sm transition-colors ${
          isActive ? "bg-indigo-600 text-white" : "text-gray-400 hover:text-gray-50 hover:bg-gray-800"
        }`
      }
    >
      <span className="shrink-0">{icon}</span>
      {expanded && <span className="truncate">{label}</span>}
    </NavLink>
  );
}

/**
 * The server's version under the app's name, linking to the About page. Read from `/health`, which answers anyone;
 * until it has, there is nothing to show rather than a placeholder.
 */
function VersionLabel() {
  const healthQ = useQuery({ queryKey: ["health"], queryFn: getHealth, staleTime: 5 * 60_000 });
  const version = healthQ.data?.version.server;
  if (!version) return null;
  return (
    <Link to="/about" title="About this server" className="block truncate text-[11px] leading-tight text-gray-500 hover:text-gray-300">
      v{version}
    </Link>
  );
}

export function Layout() {
  const [expanded, setExpanded] = useState(readExpanded);
  const { account, can, needsSetup, signOut, loading, error: authError, retry } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const [signingOut, setSigningOut] = useState(false);

  // An empty server has nothing to show until it has an admin
  if (needsSetup && location.pathname !== "/setup") return <Navigate to="/setup" replace />;
  if (loading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  // A failed lookup is not a confirmed guest: bouncing to the sign-in screen would hide a server that is simply down. Only
  // a first lookup that failed: a background one failing keeps the account it had, and the open page with its edits
  if (authError && !account) return <LoadFailure message={authError.message} onRetry={() => void retry()} />;
  // Every page needs an account, reading included: a guest signs in first and comes back to where they were going
  if (!account) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  const toggle = () => {
    setExpanded((prev) => {
      try {
        localStorage.setItem(STORAGE_KEY, String(!prev));
      } catch {
        // Not persisted; the toggle still works for this visit
      }
      return !prev;
    });
  };

  return (
    // Positioned, so whatever is absolutely placed inside is placed and clipped here: the app fills the window, and
    // nothing in it may make the document taller and scroll the whole layout out of view
    <div className="relative flex h-screen bg-gray-950 text-gray-100 overflow-hidden">
      <nav
        className={`flex flex-col gap-1 shrink-0 bg-gray-900 border-r border-gray-800 p-2 transition-[width] duration-150 ${
          expanded ? "w-48" : "w-14"
        }`}
      >
        <div className={`flex items-center mb-2 ${expanded ? "justify-between pl-2" : "justify-center"}`}>
          {expanded && (
            <div className="min-w-0">
              <NavLink to="/home" className="block text-sm font-semibold text-gray-300 hover:text-gray-50">Manga Reader</NavLink>
              <VersionLabel />
            </div>
          )}
          <button
            onClick={toggle}
            title={expanded ? "Collapse sidebar" : "Expand sidebar"}
            className="p-1.5 rounded-md text-gray-400 hover:text-gray-50 hover:bg-gray-800"
          >
            {expanded ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
          </button>
        </div>
        {/* Only what this account can actually open: the server refuses the rest anyway */}
        {can("contributor") && <NavItem to="/studio" icon={<Layers size={20} />} label="Studio" expanded={expanded} />}
        {can("contributor") && <NavItem to="/manage" icon={<FolderCog size={20} />} label="Manage" expanded={expanded} />}
        <NavItem to="/read" icon={<BookOpen size={20} />} label="Read" expanded={expanded} />

        <div className="mt-auto space-y-1">
          <ThemeToggle expanded={expanded} />
          {can("contributor") && <NavItem to="/settings" icon={<Settings size={20} />} label="Settings" expanded={expanded} />}
          <NavItem to="/user" icon={<Avatar user={account} size={20} />} label={account.display_name ?? account.username} expanded={expanded} />
          <button
            disabled={signingOut}
            onClick={() => {
              setSigningOut(true);
              signOut()
                .then(() => navigate("/login"))
                .catch((error: unknown) => toast.error(`Couldn't sign out: ${error instanceof Error ? error.message : String(error)}`))
                .finally(() => setSigningOut(false));
            }}
            title={expanded ? undefined : "Sign out"}
            className="flex w-full items-center gap-3 rounded-lg p-2.5 text-sm text-gray-400 transition-colors hover:bg-gray-800 hover:text-gray-50 disabled:opacity-50"
          >
            <span className="shrink-0"><LogOut size={20} /></span>
            {expanded && <span className="truncate">Sign out</span>}
          </button>
        </div>
      </nav>

      <div className="flex-1 min-w-0 overflow-hidden">
        <Outlet />
      </div>
      <ResourceMonitor />
    </div>
  );
}
