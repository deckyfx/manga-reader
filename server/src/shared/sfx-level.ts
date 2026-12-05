/**
 * How many of a page's sound effects a run removes. Browser-safe, so every place that asks shows the same words.
 *
 * The levels go by what cleaning one costs the drawing. An effect on a plain background is filled and costs nothing.
 * One over the art has to be redrawn, which works while it isn't too large. And some of what the detector finds as a
 * sound effect isn't one: a finger, an eye, the corner of a speech bubble (see services/sfx-choice.ts).
 */
export const SFX_LEVELS = ["off", "mild", "moderate", "aggressive"] as const;
export type SfxLevel = (typeof SFX_LEVELS)[number];

/** What a server cleans unless an admin or SFX_LEVEL says otherwise, and what plain "yes" means where that is off. */
export const DEFAULT_SFX_LEVEL = "moderate" satisfies SfxLevel;

export const SFX_LEVEL_LABELS: Record<SfxLevel, { label: string; hint: string }> = {
  off: { label: "Leave them", hint: "Sound effects stay as they are" },
  mild: { label: "Mild", hint: "Only those on a plain background, so no art is redrawn" },
  moderate: { label: "Moderate", hint: "Also those over the art, as long as they stand by themselves and aren't huge" },
  aggressive: { label: "Aggressive", hint: "Everything found, which can take parts of the drawing that only look like lettering" },
};

export const isSfxLevel = (value: unknown): value is SfxLevel => SFX_LEVELS.includes(value as SfxLevel);
