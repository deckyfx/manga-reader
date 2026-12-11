import { Activity, BookA, Boxes, Languages } from "lucide-react";
import { SectionedPage, type PageSection } from "../components/SectionedPage";
import { HealthSection } from "./settings/HealthSection";
import { ModelsSection } from "./settings/ModelsSection";
import { GlossarySection } from "./settings/GlossarySection";
import { TranslationSection } from "./settings/TranslationSection";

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
    description: "Which engine translates, the keys and addresses it needs, and how pages are cleaned.",
    render: () => <TranslationSection />,
  },
  {
    id: "glossary",
    label: "Glossary",
    icon: <BookA size={16} />,
    description: "Words and the English they are always given, for every series. The language model is told the ones a page has.",
    render: () => <GlossarySection />,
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
