import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookOpen, Loader2, Plus, Search } from "lucide-react";
import {
  copyPageIntoChapter,
  createChapter,
  createOneshot,
  createSeries,
  createVolume,
  fileWorkspace,
  getSeries,
  listSeries,
  seriesCoverUrl,
  type ChapterSummary,
  type SeriesDetail,
} from "../api";
import { MAX_SERIES_TAGS, ONESHOT_TAG, splitTags, tagProblem } from "../../src/shared/tags";
import {
  NO_VOLUME,
  chapterNumbered,
  latestChapter,
  nextNumber,
  openingGroup,
  searchChapters,
  volumeGroups,
  type VolumeGroup,
  type VolumeKey,
} from "../lib/chapter-filing";
import { seriesOptions } from "../lib/series-choice";
import { Modal } from "./Modal";
import { SplitButton } from "./SplitButton";
import { Tabs } from "./Tabs";
import { useToast } from "./Toast";
import { Toggle } from "./Toggle";

interface ChapterPickerProps {
  /** The draft being filed; leave out and give `workspaceId` to file a whole workspace. */
  pageId?: string;
  /** Files every page of this workspace instead of one draft, keeping the workspace's order. */
  workspaceId?: number;
  /** True when the page already belongs to a chapter: it can only be copied from there, never moved out. */
  filed?: boolean;
  /** Shown in the dialog so it's clear which page is being filed; also the first guess at a new chapter's title. */
  pageLabel?: string;
  /** Tags the source offered (a gallery's own), prefilled when a series is made here. */
  suggestedTags?: string[];
  /** Starts a series made here as adult, as the workspace it's filed from is. */
  adult?: boolean;
  /** The series to open on: the one the workspace is translated for, whose chapters it most likely belongs to. */
  initialSeriesId?: number | null;
  onClose: () => void;
  /** `skipped` is filled when a whole workspace was filed: pages moved but not published, or left behind. */
  onFiled: (chapterId: number, skipped?: { pageId: string; reason: string }[]) => void;
}

type StepTab = "existing" | "new";
/** The volume a new chapter goes into: one of the series', none, or one made with it. */
type VolumeChoice = VolumeKey | "new";
/** What "Create and file here" sends. */
interface NewChapterForm {
  volume: VolumeChoice;
  volumeNumber: string;
  volumeTitle: string;
  number: string;
  title: string;
}

const INPUT = "w-full rounded-lg border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none";
/** A row off screen is laid out as this tall and not drawn, so a volume of hundreds of chapters costs what is in sight. */
const ROW_STYLE = { contentVisibility: "auto", containIntrinsicSize: "auto 2.25rem" } as const;

/**
 * Files a Studio draft into a chapter: pick the series, then a chapter already there or a new one (in a volume, or a
 * volume made with it). The draft is copied by default, so the Studio keeps the original to work from; unticking "keep
 * the draft" moves the page itself.
 */
export function ChapterPicker({
  pageId,
  workspaceId,
  pageLabel,
  suggestedTags,
  adult = false,
  filed = false,
  initialSeriesId = null,
  onClose,
  onFiled,
}: ChapterPickerProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState("");
  // A one-shot made here whose pages haven't gone in yet: if filing fails, the dialog says what was made
  const [madeOneshot, setMadeOneshot] = useState<string | null>(null);
  const [seriesId, setSeriesId] = useState<number | null>(initialSeriesId);
  // The series open now, for a request's late answer to check it still belongs to the form on screen
  const seriesNow = useRef(seriesId);
  seriesNow.current = seriesId;
  const [keepDraft, setKeepDraft] = useState(true);
  // The new-series form, null while closed
  const [newSeries, setNewSeries] = useState<{ title: string; tags: string; adult: boolean } | null>(null);
  // Step 2's choices. Null is "what the series suggests" (the tab, the volume, the numbers), worked out from the series
  // once it has loaded rather than copied into state, so nothing has to wait for the load to set it
  const [tabChoice, setTabChoice] = useState<StepTab | null>(null);
  const [volumePick, setVolumePick] = useState<VolumeKey | null>(null);
  const [chapterSearch, setChapterSearch] = useState("");
  const [volumeChoice, setVolumeChoice] = useState<VolumeChoice | null>(null);
  const [volumeNumber, setVolumeNumber] = useState<string | null>(null);
  const [volumeTitle, setVolumeTitle] = useState("");
  const [chapterNumber, setChapterNumber] = useState<string | null>(null);
  const [chapterTitle, setChapterTitle] = useState(pageLabel ?? "");

  /** Opens step 2 on `id` (or goes back to step 1 with null), forgetting what was chosen in another series. */
  const openSeries = (id: number | null) => {
    setSeriesId(id);
    setTabChoice(null);
    setVolumePick(null);
    setChapterSearch("");
    setVolumeChoice(null);
    setVolumeNumber(null);
    setVolumeTitle("");
    setChapterNumber(null);
    setChapterTitle(pageLabel ?? "");
  };

  // Asked as the library, not as a reader: an adult series has to be fileable even by someone who doesn't read them,
  // and one made adult here mustn't vanish on the next step
  const seriesQ = useQuery({
    queryKey: ["series", { q: search.trim() || undefined }, "library"],
    queryFn: () => listSeries({ q: search.trim() || undefined, library: true }),
  });
  const detailQ = useQuery({ queryKey: ["series", seriesId, "library"], queryFn: () => getSeries(seriesId ?? 0, true), enabled: seriesId !== null });
  /** Puts a series as a manage route answered it into the cache, dropping what the route added beside it. */
  const keepDetail = (detail: SeriesDetail) =>
    qc.setQueryData<SeriesDetail>(["series", detail.series.id, "library"], { series: detail.series, volumes: detail.volumes, unsorted: detail.unsorted });

  const fileM = useMutation({
    // Filing a workspace can leave pages behind, and the caller reports those; a single page has nothing to report
    mutationFn: async (chapterId: number) => {
      if (workspaceId === undefined) {
        await copyPageIntoChapter(chapterId, pageId ?? "", { keep_draft: filed || keepDraft });
        return undefined;
      }
      return (await fileWorkspace(workspaceId, chapterId)).skipped;
    },
    onSuccess: (skipped, chapterId) => {
      void qc.invalidateQueries({ queryKey: ["studio-pages"] });
      void qc.invalidateQueries({ queryKey: ["inbox"] });
      if (workspaceId !== undefined) {
        void qc.invalidateQueries({ queryKey: ["workspace", workspaceId] });
        void qc.invalidateQueries({ queryKey: ["workspaces"] });
      }
      void qc.invalidateQueries({ queryKey: ["chapter", chapterId] });
      void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
      setMadeOneshot(null);
      onFiled(chapterId, skipped);
    },
  });

  const seriesM = useMutation({
    mutationFn: (form: { title: string; tags: string; adult: boolean }) =>
      createSeries({ title: form.title.trim(), adult: form.adult, tags: splitTags(form.tags) }),
    onSuccess: (series) => {
      keepDetail(series);
      void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
      setNewSeries(null);
      openSeries(series.series.id);
      // A brand-new series has no chapters: go straight to making the first
      setTabChoice("new");
    },
  });

  // "Create as one-shot": the series and its chapter "Oneshot" in one request, then the pages filed in as into any
  // chapter. Filing is the same call the chapter list makes, so the pages end as they would by naming a chapter Oneshot
  const oneshotM = useMutation({
    mutationFn: (form: { title: string; tags: string; adult: boolean }) =>
      createOneshot({ title: form.title.trim(), adult: form.adult, tags: splitTags(form.tags) }),
    onSuccess: ({ chapter_id: chapterId, oneshot_tag: tagged, ...detail }) => {
      keepDetail(detail);
      void qc.invalidateQueries({ queryKey: ["series"], refetchType: "none" });
      setNewSeries(null);
      openSeries(detail.series.id);
      setMadeOneshot(detail.series.title);
      if (tagged === "full") toast.info(`“${ONESHOT_TAG}” wasn't added: the series has the most tags it may carry (${MAX_SERIES_TAGS}), and yours were kept`);
      fileM.mutate(chapterId);
    },
  });

  const chapterM = useMutation({
    mutationFn: async (form: NewChapterForm) => {
      const id = seriesId ?? 0;
      let volumeId = typeof form.volume === "number" ? form.volume : null;
      if (form.volume === "new") {
        const { volume_id: madeId, ...detail } = await createVolume({ series_id: id, title: form.volumeTitle.trim(), number: form.volumeNumber.trim() || null });
        keepDetail(detail);
        volumeId = madeId;
        // Chosen from here on: should the chapter be refused, trying again puts it in this volume rather than making
        // a second one. Only while this series is still the one open: another series' form must not get its volume
        if (seriesNow.current === id) {
          setVolumeChoice(madeId);
          setVolumeNumber(null);
          setVolumeTitle("");
        }
      }
      const { chapter_id: chapterId, ...detail } = await createChapter({
        series_id: id,
        volume_id: volumeId,
        title: form.title.trim(),
        number: form.number.trim() || null,
      });
      keepDetail(detail);
      return { chapterId, volumeId, seriesId: id };
    },
    onSuccess: ({ chapterId, volumeId, seriesId: madeIn }) => {
      // The chapter is made: should filing fail, it is there to choose on the other tab, and the form is ready for the
      // next rather than offering to make this one again (the form of this series only)
      if (seriesNow.current === madeIn) {
        setTabChoice("existing");
        setChapterSearch("");
        setVolumePick(volumeId ?? NO_VOLUME);
        setChapterNumber(null);
        setChapterTitle(pageLabel ?? "");
      }
      fileM.mutate(chapterId);
    },
  });

  const detail = detailQ.data;
  const groups = useMemo(() => (detail ? volumeGroups(detail.volumes, detail.unsorted) : []), [detail]);
  const latest = useMemo(() => latestChapter(groups), [groups]);
  const chapterCount = groups.reduce((sum, group) => sum + group.chapters.length, 0);
  const latestVolume: VolumeKey = latest ? (groups.find((group) => group.chapters.includes(latest))?.key ?? NO_VOLUME) : NO_VOLUME;
  // What the new-chapter form shows until it is changed: the volume the series left off in, and the numbers after it
  const formVolume = volumeChoice ?? latestVolume;
  const formVolumeNumber = volumeNumber ?? nextNumber(detail?.volumes.map((volume) => volume.number) ?? []);
  const formNumber = chapterNumber ?? nextNumber(groups.flatMap((group) => group.chapters.map((chapter) => chapter.number)));
  const tab: StepTab = tabChoice ?? (chapterCount > 0 ? "existing" : "new");

  const busy = fileM.isPending || seriesM.isPending || chapterM.isPending || oneshotM.isPending;
  // The server's own tag limits, checked as the field is typed in so the form says what's wrong before sending
  const seriesTagProblem = newSeries ? tagProblem(splitTags(newSeries.tags)) : null;
  const error = fileM.error ?? seriesM.error ?? chapterM.error ?? oneshotM.error;
  // "Create “…”" for what was typed, unless a series is called exactly that (the combobox's rule)
  const createOption = search.trim() ? seriesOptions(seriesQ.data ?? [], search).find((option) => option.kind === "create") : undefined;

  const openNewSeries = (title: string) =>
    setNewSeries({ title, tags: (suggestedTags ?? []).slice(0, MAX_SERIES_TAGS).join(", "), adult });

  return (
    <Modal
      title={pageLabel ? `File “${pageLabel}” into a chapter` : "File into a chapter"}
      onClose={onClose}
      width="max-w-5xl"
      height="h-[85vh]"
      scrollBody={false}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-red-400">{error.message}</span>}
          {workspaceId !== undefined ? (
            <span className="mr-auto self-center text-xs text-gray-500">
              The pages move into the chapter in this order, and the translated ones are published.
            </span>
          ) : filed ? (
            <span className="mr-auto self-center text-xs text-gray-500">The chapter gets its own copy; this page stays where it is.</span>
          ) : (
            <Toggle
              size="sm"
              checked={keepDraft}
              onChange={setKeepDraft}
              title="Off moves the page instead of copying it"
              className="mr-auto self-center text-xs text-gray-400"
            >
              Keep the draft in the Inbox
            </Toggle>
          )}
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">Cancel</button>
        </>
      }
    >
      {seriesId === null ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex items-center gap-2">
            <label className="flex flex-1 items-center gap-2 rounded-lg border border-gray-700 bg-gray-950 px-2 py-1.5">
              <Search size={14} className="text-gray-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  // Enter takes the best match, or makes the series when nothing matches. Not while an input method is
                  // composing (a Japanese title): that Enter confirms the word
                  if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  // Still asking the library: what matches isn't known yet, so neither is whether to make one
                  if (seriesQ.isPending) return;
                  const first = seriesQ.data?.[0];
                  if (first) openSeries(first.id);
                  else if (createOption?.kind === "create" && newSeries === null) openNewSeries(createOption.title);
                }}
                placeholder="Search series, or type a new one's title"
                aria-label="Search series"
                className="flex-1 bg-transparent text-sm focus:outline-none"
              />
            </label>
            <button
              onClick={() => openNewSeries(search.trim() || pageLabel || "")}
              disabled={newSeries !== null}
              className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800 disabled:opacity-40"
            >
              <Plus size={14} /> New series
            </button>
          </div>

          {createOption?.kind === "create" && newSeries === null && !seriesQ.isLoading && (
            <button
              onClick={() => openNewSeries(createOption.title)}
              className="flex items-center gap-2 self-start rounded-lg border border-dashed border-indigo-800 px-3 py-1.5 text-left text-sm text-indigo-200 hover:border-indigo-500 hover:bg-indigo-950/40"
            >
              <Plus size={14} className="shrink-0" /> Create “{createOption.title}” as a new series
            </button>
          )}

          {newSeries && (
            <form
              className="space-y-2 rounded-lg border border-indigo-900/60 bg-gray-950 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (newSeries.title.trim() && !seriesTagProblem) seriesM.mutate(newSeries);
              }}
            >
              <input
                value={newSeries.title}
                onChange={(e) => setNewSeries({ ...newSeries, title: e.target.value })}
                placeholder="Series title"
                maxLength={200}
                autoFocus
                className={INPUT}
              />
              <input
                value={newSeries.tags}
                onChange={(e) => setNewSeries({ ...newSeries, tags: e.target.value })}
                placeholder="Tags, separated by commas"
                className={INPUT}
              />
              {seriesTagProblem && <p className="text-xs text-red-400">{seriesTagProblem}</p>}
              {(suggestedTags?.length ?? 0) > 0 && (
                <p className="text-xs text-gray-500">The tags came from the page this workspace was imported from; edit them as you like.</p>
              )}
              <div className="flex items-center gap-3">
                <Toggle size="sm" checked={newSeries.adult} onChange={(on) => setNewSeries({ ...newSeries, adult: on })} className="text-xs text-gray-400">
                  Adult
                </Toggle>
                <button type="button" onClick={() => setNewSeries(null)} className="ml-auto rounded-lg px-3 py-1 text-sm text-gray-400 hover:bg-gray-800">
                  Cancel
                </button>
                <SplitButton
                  label="More ways to create it"
                  disabled={!newSeries.title.trim() || seriesTagProblem !== null || busy}
                  actions={[{
                    key: "oneshot",
                    label: "Create as one-shot",
                    hint: `One chapter, “Oneshot”, with the pages filed into it; tagged “${ONESHOT_TAG}”`,
                    onSelect: () => oneshotM.mutate(newSeries),
                  }]}
                >
                  <button
                    type="submit"
                    disabled={!newSeries.title.trim() || seriesTagProblem !== null || busy}
                    className="flex items-center gap-1.5 rounded-l-lg bg-indigo-600 px-3 py-1 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                  >
                    {(seriesM.isPending || oneshotM.isPending) && <Loader2 size={13} className="animate-spin" />} Create series
                  </button>
                </SplitButton>
              </div>
            </form>
          )}

          {seriesQ.isLoading ? (
            <Loader2 size={16} className="animate-spin text-gray-500" />
          ) : seriesQ.isError ? (
            <p className="text-sm text-red-400">The library couldn't be read: {seriesQ.error.message}</p>
          ) : (seriesQ.data?.length ?? 0) === 0 ? (
            <p className="text-sm text-gray-500">{search.trim() ? "No series matches." : "No series yet — make one with “New series”."}</p>
          ) : (
            <ul className="grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(130px,1fr))] content-start gap-3 overflow-y-auto pr-1">
              {seriesQ.data?.map((entry) => (
                <li key={entry.id}>
                  <button
                    onClick={() => openSeries(entry.id)}
                    title={entry.title}
                    className="group flex w-full flex-col overflow-hidden rounded-lg border border-gray-800 bg-gray-950 text-left transition-colors hover:border-indigo-500"
                  >
                    <div className="flex aspect-[2/3] w-full items-center justify-center bg-gray-900">
                      {entry.has_cover ? (
                        <img src={seriesCoverUrl(entry.id, entry.updated_at, true)} alt="" loading="lazy" className="h-full w-full object-cover" />
                      ) : (
                        <BookOpen size={24} className="text-gray-700" />
                      )}
                    </div>
                    <div className="space-y-0.5 p-2">
                      <p className="line-clamp-2 text-sm leading-snug">{entry.title}</p>
                      <p className="text-xs text-gray-500">
                        {entry.chapters} ch{entry.adult && <span className="ml-1.5 text-rose-400">adult</span>}
                      </p>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {madeOneshot && fileM.isError && (
            <p className="rounded-lg border border-amber-800/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
              The series “{madeOneshot}” and its chapter “Oneshot” were made, but{" "}
              {workspaceId === undefined ? "the page couldn't be filed into it" : "the pages couldn't be filed into it"}: {fileM.error.message}.{" "}
              {workspaceId === undefined
                ? // A copy is made before it is published, so a failure after that leaves the copy in the chapter
                  "The page may be in “Oneshot” already: open that chapter in Manage to check before choosing it again, or a second copy is made."
                : "Choose “Oneshot” below to try again: pages already moved are not moved twice."}{" "}
              Or delete the series from Manage.
            </p>
          )}
          <div className="flex items-center gap-3">
            <div className="flex h-14 w-10 shrink-0 items-center justify-center overflow-hidden rounded bg-gray-950">
              {detail?.series.has_cover ? (
                <img src={seriesCoverUrl(detail.series.id, detail.series.updated_at, true)} alt="" className="h-full w-full object-cover" />
              ) : (
                <BookOpen size={16} className="text-gray-700" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="truncate font-semibold" title={detail?.series.title}>{detail?.series.title ?? "…"}</h3>
              {detail && (
                <p className="text-xs text-gray-500">
                  {chapterCount} chapter{chapterCount === 1 ? "" : "s"}
                  {detail.volumes.length > 0 && ` in ${detail.volumes.length} volume${detail.volumes.length === 1 ? "" : "s"}`}
                </p>
              )}
            </div>
            {/* Not while something is being made or filed here: its answer belongs to this series' form */}
            <button
              onClick={() => {
                openSeries(null);
                setMadeOneshot(null);
              }}
              disabled={busy}
              className="flex shrink-0 items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200 disabled:opacity-40"
            >
              <ArrowLeft size={12} /> Another series
            </button>
          </div>

          {detailQ.isLoading ? (
            <Loader2 size={16} className="animate-spin text-gray-500" />
          ) : detailQ.isError ? (
            <p className="text-sm text-red-400">This series couldn't be read: {detailQ.error.message}</p>
          ) : detail ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <Tabs
                label="Where to file"
                selected={tab}
                onSelect={setTabChoice}
                listClassName="px-0"
                panelClassName="flex min-h-0 flex-1 flex-col pt-3"
                tabs={[
                  {
                    id: "existing",
                    label: "Existing chapter",
                    panel: (
                      <ExistingChapters
                        groups={groups}
                        latestId={latest?.id ?? null}
                        picked={volumePick ?? openingGroup(groups)}
                        onPickVolume={setVolumePick}
                        query={chapterSearch}
                        onQuery={setChapterSearch}
                        shown={tab === "existing"}
                        busy={busy}
                        filing={fileM.isPending ? fileM.variables : null}
                        onFile={(chapterId) => fileM.mutate(chapterId)}
                        onMakeOne={() => setTabChoice("new")}
                      />
                    ),
                  },
                  {
                    id: "new",
                    label: "New chapter / volume",
                    panel: (
                      // Scrolls by itself: the dialog's body doesn't, and "New volume…" can make the form taller than a short window
                      <form
                        className="min-h-0 max-w-2xl flex-1 space-y-4 overflow-y-auto pr-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!chapterTitle.trim() || (formVolume === "new" && !volumeTitle.trim())) return;
                          chapterM.mutate({ volume: formVolume, volumeNumber: formVolumeNumber, volumeTitle, number: formNumber, title: chapterTitle });
                        }}
                      >
                        <div className="space-y-2">
                          <label className="block space-y-1">
                            <span className="text-xs text-gray-400">Volume</span>
                            <select
                              value={String(formVolume)}
                              onChange={(e) => {
                                const value = e.target.value;
                                setVolumeChoice(value === NO_VOLUME || value === "new" ? value : Number(value));
                              }}
                              className={INPUT}
                            >
                              {detail.volumes.map((volume) => (
                                <option key={volume.id} value={volume.id}>{groups.find((group) => group.key === volume.id)?.label ?? volume.title}</option>
                              ))}
                              <option value={NO_VOLUME}>No volume</option>
                              <option value="new">New volume…</option>
                            </select>
                          </label>
                          {formVolume === "new" && (
                            // Laid out as the chapter's row below: INPUT is full width, so each input sits in a label that
                            // sets its width (a width on the input itself fought INPUT's and left the title one letter wide)
                            <div className="flex gap-2 rounded-lg border border-indigo-900/60 bg-gray-950 p-3">
                              <label className="w-24 shrink-0 space-y-1">
                                <span className="text-xs text-gray-400">Volume no.</span>
                                <input value={formVolumeNumber} onChange={(e) => setVolumeNumber(e.target.value)} maxLength={20} className={INPUT} />
                              </label>
                              <label className="min-w-0 flex-1 space-y-1">
                                <span className="text-xs text-gray-400">Volume title</span>
                                <input value={volumeTitle} onChange={(e) => setVolumeTitle(e.target.value)} maxLength={200} autoFocus className={INPUT} />
                              </label>
                            </div>
                          )}
                        </div>
                        <div className="flex gap-2">
                          <label className="w-24 shrink-0 space-y-1">
                            <span className="text-xs text-gray-400">Chapter no.</span>
                            <input value={formNumber} onChange={(e) => setChapterNumber(e.target.value)} maxLength={20} className={INPUT} />
                          </label>
                          <label className="min-w-0 flex-1 space-y-1">
                            <span className="text-xs text-gray-400">Chapter title</span>
                            <input value={chapterTitle} onChange={(e) => setChapterTitle(e.target.value)} maxLength={200} className={INPUT} />
                          </label>
                        </div>
                        <DuplicateNumber
                          groups={groups}
                          number={formNumber}
                          onShow={(number) => {
                            // Found by its number, so it is the first row whatever volume it is in
                            setTabChoice("existing");
                            setChapterSearch(number);
                          }}
                        />
                        <button
                          type="submit"
                          disabled={!chapterTitle.trim() || (formVolume === "new" && !volumeTitle.trim()) || busy}
                          className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                        >
                          {(chapterM.isPending || fileM.isPending) && <Loader2 size={13} className="animate-spin" />}
                          {formVolume === "new" ? "Create the volume and chapter, and file here" : "Create the chapter and file here"}
                        </button>
                      </form>
                    ),
                  },
                ]}
              />
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

/**
 * The series' chapters to file into: volumes down the left, the picked one's chapters on the right, and a search over
 * both that finds a chapter in any volume by number or title (its results stand in for the two lists while it has text).
 */
function ExistingChapters({ groups, latestId, picked, onPickVolume, query, onQuery, shown, busy, filing, onFile, onMakeOne }: {
  groups: readonly VolumeGroup<ChapterSummary>[];
  latestId: number | null;
  picked: VolumeKey | null;
  onPickVolume: (key: VolumeKey) => void;
  query: string;
  onQuery: (query: string) => void;
  /** The tab is the one in sight: only then can the list be scrolled to the latest chapter. */
  shown: boolean;
  busy: boolean;
  /** The chapter being filed into, for its spinner. */
  filing: number | null | undefined;
  onFile: (chapterId: number) => void;
  onMakeOne: () => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const group = groups.find((entry) => entry.key === picked) ?? groups[0];
  const hits = useMemo(() => searchChapters(groups, query), [groups, query]);
  const searching = query.trim() !== "";
  const total = groups.reduce((sum, entry) => sum + entry.chapters.length, 0);

  // A long volume opens with its latest chapter in sight, where new pages most likely go. The list's own scroll, not
  // scrollIntoView, which would scroll the dialog around it too
  useEffect(() => {
    const list = listRef.current;
    if (!shown || searching || !list) return;
    const row = list.querySelector<HTMLElement>("[data-latest]");
    list.scrollTop = row ? Math.max(0, row.offsetTop - list.clientHeight / 2) : 0;
  }, [group?.key, shown, searching]);

  if (total === 0) {
    return (
      <div className="space-y-2 text-sm text-gray-500">
        <p>This series has no chapters yet.</p>
        <button type="button" onClick={onMakeOne} className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-3 py-1.5 text-gray-300 hover:bg-gray-800">
          <Plus size={14} /> Make the first
        </button>
      </div>
    );
  }

  const row = (chapter: ChapterSummary, volume?: string) => (
    <li key={chapter.id} style={ROW_STYLE} data-latest={chapter.id === latestId ? "" : undefined}>
      <button
        type="button"
        onClick={() => onFile(chapter.id)}
        disabled={busy}
        title={chapter.title}
        className="flex h-9 w-full items-center gap-3 bg-gray-950 px-3 text-left hover:bg-gray-900 disabled:opacity-50"
      >
        <span className="w-12 shrink-0 truncate text-right text-sm tabular-nums text-gray-400">{chapter.number ?? "—"}</span>
        <span className="min-w-0 flex-1 truncate text-sm">{chapter.title}</span>
        {volume !== undefined && <span className="max-w-48 shrink-0 truncate text-xs text-gray-500">{volume}</span>}
        {chapter.id === latestId && <span className="shrink-0 rounded bg-indigo-950 px-1.5 text-[10px] uppercase tracking-wide text-indigo-300">latest</span>}
        <span className="w-12 shrink-0 text-right text-xs tabular-nums text-gray-500">{chapter.pages} pg</span>
        {filing === chapter.id ? <Loader2 size={13} className="shrink-0 animate-spin text-gray-400" /> : <span className="w-[13px] shrink-0" />}
      </button>
    </li>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <label className="flex items-center gap-2 rounded-lg border border-gray-700 bg-gray-950 px-2 py-1.5">
        <Search size={14} className="text-gray-500" />
        <input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Find a chapter by number or title, in any volume"
          aria-label="Find a chapter"
          className="flex-1 bg-transparent text-sm focus:outline-none"
        />
      </label>
      {searching ? (
        hits.length === 0 ? (
          <p className="text-sm text-gray-500">No chapter matches.</p>
        ) : (
          <ul aria-label="Chapters found" className="min-h-0 flex-1 divide-y divide-gray-800 overflow-y-auto rounded-lg border border-gray-800">
            {hits.map((hit) => row(hit.chapter, hit.group.label))}
          </ul>
        )
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,15rem)_minmax(0,1fr)] gap-3">
          <ul aria-label="Volumes" className="min-h-0 space-y-0.5 overflow-y-auto rounded-lg border border-gray-800 bg-gray-950 p-1">
            {groups.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  onClick={() => onPickVolume(entry.key)}
                  aria-pressed={entry.key === group?.key}
                  title={entry.label}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm ${
                    entry.key === group?.key ? "bg-indigo-600/25 font-medium text-gray-50" : "text-gray-300 hover:bg-gray-900"
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  <span className="shrink-0 text-xs tabular-nums text-gray-500">{entry.chapters.length}</span>
                </button>
              </li>
            ))}
          </ul>
          {group && group.chapters.length > 0 ? (
            <ul ref={listRef} aria-label={`Chapters in ${group.label}`} className="relative min-h-0 divide-y divide-gray-800 overflow-y-auto rounded-lg border border-gray-800">
              {group.chapters.map((chapter) => row(chapter))}
            </ul>
          ) : (
            <p className="text-sm text-gray-500">No chapters in this volume yet.</p>
          )}
        </div>
      )}
    </div>
  );
}

/** Warns that a chapter by this number is there already, with a way to go and file into it instead. */
function DuplicateNumber({ groups, number, onShow }: { groups: readonly VolumeGroup<ChapterSummary>[]; number: string; onShow: (number: string) => void }) {
  const twin = chapterNumbered(groups, number);
  if (!twin?.number) return null;
  const twinNumber = twin.number;
  return (
    <p className="text-xs text-amber-300">
      Chapter {twin.number} is there already (“{twin.title}”).{" "}
      <button type="button" onClick={() => onShow(twinNumber)} className="text-indigo-300 underline hover:text-indigo-200">File into it instead</button>
    </p>
  );
}
