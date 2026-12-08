/**
 * The kinds of meaning a translator is told about before it translates a page (see services/translation-notes.ts).
 * Browser-safe, so the Settings page names them as the server does.
 *
 * Five are the dictionary's own marks on a sense. The last, `sexual`, is not: the dictionary marks no sense of 筆おろし,
 * whose third is "man losing his virginity", and that is the kind of meaning a translator misses — an innocent first sense
 * with a sexual one behind it. So a sense whose English is about sex counts as one too, but only behind another sense.
 */
export const NOTE_CATEGORIES = ["slang", "net_slang", "manga_slang", "vulgar", "x_rated", "sexual", "colloquial", "internet"] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export const NOTE_CATEGORY_LABELS: Record<NoteCategory, { label: string; hint: string }> = {
  slang: { label: "Slang", hint: "Senses the dictionary marks as slang" },
  net_slang: { label: "Internet slang", hint: "草 for \"lol\", 鯖 for a game server" },
  manga_slang: { label: "Manga slang", hint: "The dictionary's manga slang" },
  vulgar: { label: "Vulgar", hint: "Senses the dictionary marks as vulgar" },
  x_rated: { label: "X-rated", hint: "Senses the dictionary marks as rude or X-rated" },
  sexual: { label: "Hidden sexual meaning", hint: "A sexual sense behind an innocent first one, which the dictionary doesn't mark: 筆おろし" },
  colloquial: { label: "Colloquial", hint: "Everyday speech the dictionary marks colloquial: 推し for \"one's favourite\"" },
  internet: { label: "Internet", hint: "Words of the Internet's own: 生配信 for \"live stream\", not \"raw delivery\"" },
};

/**
 * What counts unless an admin says otherwise: all but colloquial. Measured over the 136 pages this server had translated,
 * colloquial alone added 119 notes where the others made 24, most of them the grammar of speech (てる on 38 pages, そんな,
 * なんで). Even with common words and dependent tokens left out it adds 30, still mostly phrases a translator knows
 * (いいよ, 来た, 何これ), and some the wrong entry of a homograph (なんで as "therefore", where a page means "why").
 * 推し doesn't need it: its "one's favourite" is slang.
 */
export const DEFAULT_NOTE_CATEGORIES: readonly NoteCategory[] = NOTE_CATEGORIES.filter((c) => c !== "colloquial");

export const isNoteCategory = (value: unknown): value is NoteCategory => NOTE_CATEGORIES.includes(value as NoteCategory);
