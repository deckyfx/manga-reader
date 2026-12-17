import { Activity, BookA, BookOpen, Boxes, Eraser, Fingerprint, Languages } from "lucide-react";
import { SectionedPage, type PageSection } from "../components/SectionedPage";
import { HealthSection } from "./settings/HealthSection";
import { ModelsSection } from "./settings/ModelsSection";
import { GlossarySection } from "./settings/GlossarySection";
import { CleaningSection } from "./settings/CleaningSection";
import { DictionarySection } from "./settings/DictionarySection";
import { TranslationSection } from "./settings/TranslationSection";
import { SignInSection } from "./settings/SignInSection";

const SECTIONS: PageSection[] = [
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
  {
    id: "sign-in",
    label: "Sign-in",
    icon: <Fingerprint size={16} />,
    title: "Sign-in provider",
    description: "Signing in with an OpenID Connect provider such as Pocket ID, beside the password.",
    render: () => <SignInSection />,
  },
];

/**
 * How this server is set up. An admin changes the engines, keys, addresses and models here while it runs; where it
 * listens and where it keeps things come from the environment it started with.
 */
export function SettingsPage() {
  return (
    <SectionedPage
      heading="Settings"
      subheading="How this server is set up."
      basePath="/settings"
      sections={SECTIONS}
    />
  );
}
