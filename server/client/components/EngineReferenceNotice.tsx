import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { Link } from "react-router";
import { getSettings } from "../api";
import { takesReference, TRANSLATOR_NAMES } from "../../src/shared/engine-reference";

/** What is kept for the language model alone, in the place that notice stands. */
type Kept = "glossary" | "series-notes" | "dictionary-notes";

/** What goes unused while another engine translates. */
const UNUSED: Record<Kept, string> = {
  glossary: "this glossary isn't used until the language model is chosen",
  "series-notes": "these notes, characters and glossary aren't used until the language model is chosen",
  "dictionary-notes": "dictionary notes aren't sent until the language model is chosen",
};

/**
 * Says, where a glossary or notes are set up, that the engine translating now doesn't read them: only the language
 * model does (shared/engine-reference.ts). Nothing is hidden or disabled, since what is written is kept for when the
 * language model is used. Shows nothing while the settings load, or when they can't be read.
 */
export function EngineReferenceNotice({ kept, newTab = false, className = "" }: {
  kept: Kept;
  /** Opens Settings in a new tab: from a panel over unsaved work, which following the link would leave behind. */
  newTab?: boolean;
  className?: string;
}) {
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: getSettings });
  const settings = settingsQ.data;
  if (!settings || takesReference(settings.translation_engine_in_use)) return null;
  const name = TRANSLATOR_NAMES[settings.translation_engine_in_use];
  const engine = name.charAt(0).toUpperCase() + name.slice(1);
  const byAuto = settings.preferred_translation_engine === "auto";
  return (
    <p className={`flex items-start gap-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-200 ${className}`}>
      <AlertTriangle size={14} className="mt-px shrink-0" aria-hidden />
      <span>
        Your translator is {engine}{byAuto ? " (auto's choice)" : ""}: {UNUSED[kept]} in{" "}
        <Link
          to="/settings/translation"
          {...(newTab ? { target: "_blank", rel: "noreferrer" } : {})}
          className="text-amber-100 underline hover:text-white"
        >
          Settings → Translation
        </Link>
        .
      </span>
    </p>
  );
}
