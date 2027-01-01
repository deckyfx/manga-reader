import { Navigate, useLocation, useParams } from "react-router";
import { Activity, BookA, BookOpen, Boxes, Eraser, Fingerprint, Languages, MonitorSmartphone, ScanText, ShieldAlert, Users, Wrench } from "lucide-react";
import { useAuth } from "../auth/AuthProvider";
import { SectionedPage, type PageSection } from "../components/SectionedPage";
import { HealthSection } from "./settings/HealthSection";
import { ModelsSection } from "./settings/ModelsSection";
import { GlossarySection } from "./settings/GlossarySection";
import { CleaningSection } from "./settings/CleaningSection";
import { DictionarySection } from "./settings/DictionarySection";
import { TranslationSection } from "./settings/TranslationSection";
import { SignInSection } from "./settings/SignInSection";
import { PolicySection } from "./settings/PolicySection";
import { UsersSection } from "./settings/UsersSection";
import { SessionsSection } from "./settings/SessionsSection";
import { ScansSection } from "./settings/ScansSection";
import { MaintenanceSection } from "./settings/MaintenanceSection";

/** Sections that moved, by their old address: a bookmark, or the provider test's way back, still lands on them. */
const MOVED: Record<string, string> = { "sign-in": "authentication" };

/** One part of a section that holds two: its own heading and line, on a card like the account page's. */
function Part({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900 p-5">
      <h3 className="text-sm font-semibold text-gray-100">{title}</h3>
      <p className="mt-1 text-xs text-gray-400">{description}</p>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/**
 * How this server is set up, and who uses it. Contributors see how the pipeline is set up and may read it; an admin
 * also changes it, and has the sections about accounts and sign-in, which nobody else is shown. Where it listens and
 * where it keeps things come from the environment it started with.
 */
export function SettingsPage() {
  const { account, can } = useAuth();
  const { section } = useParams();
  const { search } = useLocation();
  if (section && MOVED[section]) return <Navigate to={`/settings/${MOVED[section]}${search}`} replace />;
  // The layout has made sure of an account; the sidebar offers this page from contributor up
  if (!account || !can("contributor")) return <ForContributors />;

  const sections: PageSection[] = [
    {
      id: "health",
      label: "Health",
      icon: <Activity size={16} />,
      title: "Server health",
      description: "What has finished loading, and what this server is running.",
      render: () => <HealthSection />,
    },
    {
      id: "models",
      label: "Models",
      icon: <Boxes size={16} />,
      description: "The model each stage of the pipeline loads, which are switched on, and the OCR reader.",
      render: () => <ModelsSection />,
    },
    {
      id: "translation",
      label: "Translation",
      icon: <Languages size={16} />,
      description: "Which engine translates, and what that engine needs set up.",
      render: () => <TranslationSection />,
    },
    {
      id: "dictionary",
      label: "Dictionary",
      icon: <BookOpen size={16} />,
      description: "The notes the language model is told about slang and crude words, and which Jitendex build the dictionary is.",
      render: () => <DictionarySection />,
    },
    {
      id: "cleaning",
      label: "Cleaning",
      icon: <Eraser size={16} />,
      description: "How text is cleaned off a page, and how many sound effects go with it.",
      render: () => <CleaningSection />,
    },
    {
      id: "glossary",
      label: "Glossary",
      icon: <BookA size={16} />,
      description: "Words and the English they are always given, for every series. The language model is told the ones a page has.",
      render: () => <GlossarySection />,
    },
  ];
  if (can("admin")) {
    sections.push(
      {
        id: "authentication",
        label: "Authentication",
        icon: <Fingerprint size={16} />,
        description: "Who may create an account, and signing in with a provider beside the password.",
        render: () => (
          <div className="space-y-6">
            <Part title="Registration" description="With this off, accounts come from you.">
              <PolicySection />
            </Part>
            <Part title="Sign-in provider" description="Signing in with an OpenID Connect provider such as Pocket ID, beside the password.">
              <SignInSection />
            </Part>
          </div>
        ),
      },
      {
        id: "users",
        label: "Accounts",
        icon: <Users size={16} />,
        description: "Changing a role or suspending an account signs it out everywhere.",
        render: () => <UsersSection myId={account.id} />,
      },
      {
        id: "sessions",
        label: "Sessions",
        icon: <MonitorSmartphone size={16} />,
        description: "Every browser signed in to this server right now.",
        render: () => <SessionsSection />,
      },
      {
        id: "scans",
        label: "Scans",
        icon: <ScanText size={16} />,
        title: "Scan log",
        description: "Every region scanned through this server: who ran it, and what came back.",
        render: () => <ScansSection />,
      },
      {
        id: "maintenance",
        label: "Maintenance",
        icon: <Wrench size={16} />,
        description: "Jobs to run by hand when something in the library needs putting right.",
        render: () => <MaintenanceSection />,
      },
    );
  }

  return (
    <SectionedPage
      heading="Settings"
      subheading="How this server is set up, and who uses it."
      basePath="/settings"
      sections={sections}
    />
  );
}

/** What a reader who opens the address by hand is told: the sidebar doesn't offer it to them. */
function ForContributors() {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <p className="flex items-center gap-2 text-sm text-gray-400">
        <ShieldAlert size={16} className="text-amber-400" />
        Settings are for contributors and admins.
      </p>
    </div>
  );
}

/** Where the old Server area's sections are now: `/admin/<section>` goes on to the same section under Settings. */
export function OldServerArea() {
  const { section } = useParams();
  const moved: Record<string, string> = { registration: "authentication" };
  return <Navigate to={`/settings/${section ? (moved[section] ?? section) : "users"}`} replace />;
}
