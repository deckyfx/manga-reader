import { Navigate, useLocation, useParams } from "react-router";
import { KeyRound, Loader2, MonitorSmartphone, ScanText, Shield, TerminalSquare, UserRound } from "lucide-react";
import { useEffect } from "react";
import { useAuth } from "../auth/AuthProvider";
import { useDialogHold } from "../stores/dialog-hold";
import { LoadFailure } from "../components/LoadFailure";
import { Avatar } from "../components/Avatar";
import { SectionedPage, type PageSection } from "../components/SectionedPage";
import { ApiKeySection } from "./user/ApiKeySection";
import { PasskeySection } from "./user/PasskeySection";
import { ProfileSection } from "./user/ProfileSection";
import { ScansSection } from "./user/ScansSection";
import { SecuritySection } from "./user/SecuritySection";
import { SessionSection } from "./user/SessionSection";

/** Your own account: who you are, what guards it, the keys your tools use, and where you're signed in. */
export function UserPage() {
  const { account, loading, error, retry } = useAuth();
  const { section } = useParams();
  const { search } = useLocation();
  // A background lookup that failed holds the page's controls (below) and its dialogs, which are drawn on the body
  // (confirmations at the root), out of the page's reach. Before the returns: a hook runs on every render
  const setHold = useDialogHold((state) => state.setReason);
  const holdReason = error !== null && account !== null ? error.message : null;
  useEffect(() => {
    setHold(holdReason);
    return () => setHold(null);
  }, [holdReason, setHold]);
  // The sign-in provider's links are a card of Security now: an old address, or the link flow's way back, lands there
  if (section === "sign-in") return <Navigate to={`/user/security${search}`} replace />;
  if (loading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  // A failed lookup is not a confirmed guest: bouncing to the sign-in screen would hide a server that is simply down.
  // Only a first lookup that failed: a background one failing keeps the account it had, and the open forms with their edits
  if (error && !account) return <LoadFailure message={error.message} onRetry={() => void retry()} />;
  if (!account) return <Navigate to="/login" replace />;

  // Readers have no tools to sign in, so those two sections aren't theirs to see
  const usesTools = account.role !== "reader";
  const sections: PageSection[] = [
    {
      id: "profile",
      label: "Profile",
      icon: <UserRound size={16} />,
      title: account.display_name ?? account.username,
      description: "Your picture, name and email, which you change here, and your role, which an admin decides.",
      render: () => <ProfileSection account={account} />,
    },
    {
      id: "security",
      label: "Security",
      icon: <Shield size={16} />,
      description: "Your password, the authenticator apps that back it up, and the sign-in provider's identity linked to you.",
      render: () => <SecuritySection />,
    },
    ...(usesTools
      ? [{
        id: "passkeys",
        label: "Passkeys",
        icon: <KeyRound size={16} />,
        description: "A fingerprint, face or security key, confirming your password rather than replacing it.",
        render: () => <PasskeySection canUse />,
      }, {
        id: "api-keys",
        label: "API keys",
        icon: <TerminalSquare size={16} />,
        description: "What the browser extension and the desktop app sign in with. OCR refuses to run without one.",
        render: () => <ApiKeySection canUse />,
      }, {
        id: "scans",
        label: "Scans",
        icon: <ScanText size={16} />,
        title: "Your scans",
        description: "Every region you've scanned through this server, and what came back.",
        render: () => <ScansSection userId={account.id} />,
      }] satisfies PageSection[]
      : []),
    {
      id: "sessions",
      label: "Sessions",
      icon: <MonitorSmartphone size={16} />,
      title: "Where you're signed in",
      description: "Sign out anything you don't recognise.",
      render: () => <SessionSection />,
    },
  ];

  // A background lookup that failed leaves it unconfirmed whose session this is (another tab may have signed in as
  // somebody else): the drafts stay in sight, but nothing here is sent until the lookup works again. Keyed by the
  // account, so another account's page never starts from this one's drafts
  const unconfirmed = error !== null;
  const held = sections.map((part) => ({
    ...part,
    render: () => (
      <>
        {unconfirmed && (
          <div className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-amber-700 bg-amber-950/40 px-3 py-2 text-sm text-amber-200">
            Couldn't confirm who is signed in ({error.message}), so nothing here can be saved until it is.
            <button type="button" onClick={() => void retry()} className="rounded bg-gray-800 px-2 py-1 text-gray-100 hover:bg-gray-700">
              Retry
            </button>
          </div>
        )}
        <fieldset key={account.id} disabled={unconfirmed} className="contents">
          {part.render()}
        </fieldset>
      </>
    ),
  }));

  return (
    <SectionedPage
      badge={<Avatar user={account} size={40} />}
      heading={account.display_name ?? account.username}
      subheading={`Signed in as ${account.username}`}
      basePath="/user"
      sections={held}
    />
  );
}
