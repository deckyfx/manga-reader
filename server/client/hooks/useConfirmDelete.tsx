/**
 * The delete confirmation, which for an admin also offers "Delete and purge…": the plain delete returns pages to the
 * Inbox, the purge removes them and their files for good (services/library-purge.ts). Anybody else gets the plain
 * question alone, exactly as `useConfirm` asks it.
 */
import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { purgeLibrary, purgePreview, type PurgeKind } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { useChoice, useConfirm, type ConfirmOptions } from "../components/ConfirmDialog";
import { toast } from "../components/Toast";

/** What a delete could purge instead, and what to do once it has. */
export interface PurgeOffer {
  kind: PurgeKind;
  id: string | number;
  onPurged: () => void;
}

/** What a confirmed purge is of, fixed when it was confirmed. */
interface PurgeTarget extends PurgeOffer {
  /** The preview's: the server purges this scope or nothing. */
  scope: string;
  name: string;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const WHAT: Record<PurgeKind, string> = { page: "page", chapter: "chapter", volume: "volume", series: "series" };

/**
 * Returns `confirmDelete(options, purge)` — resolving true when the plain delete was confirmed, so the caller deletes —
 * and `purging`, while a purge runs. Choosing "Delete and purge…" leads to the purge's own preview and confirmation,
 * and the purge itself, here; the caller only hears of it through `purge.onPurged`.
 */
export function useConfirmDelete(): { confirmDelete: (options: ConfirmOptions, purge: PurgeOffer) => Promise<boolean>; purging: boolean } {
  const { can } = useAuth();
  const choose = useChoice();
  const confirm = useConfirm();
  const qc = useQueryClient();
  // Whether a purge from here runs, known at once: `isPending` reaches a callback only with the next render, and a
  // dialog opened before the purge started is answered after it. One at a time, so a row can't be purged twice
  const running = useRef(false);
  // The target is the mutation's variables, captured when its preview was confirmed: never read from the page, which
  // may by then show another series. What follows a purge is here, with the mutation, rather than in `mutate`'s own
  // callbacks: those are dropped once the component is gone — the page left while the purge runs — and these run
  // whatever became of it. The toasts are the app-wide ones, for the same reason
  const purgeM = useMutation({
    mutationFn: (target: PurgeTarget) => purgeLibrary(target),
    onSuccess: (done, target) => {
      toast.success(`Purged “${target.name}”: ${plural(done.pages, "page")} removed for good`);
      if (done.folders_left > 0) toast.info(`${plural(done.folders_left, "folder")} couldn't be removed yet; the server removes them at its next start`);
      // Whatever lists what went, wherever it is shown, then whatever the place it was purged from does
      for (const key of [["series"], ["chapter"], ["inbox"], ["studio-pages"], ["workspaces"]]) void qc.invalidateQueries({ queryKey: key });
      target.onPurged();
    },
    onError: (err, target) => toast.error(`Couldn't purge “${target.name}”: ${err.message}`),
    onSettled: () => {
      running.current = false;
    },
  });

  /** Says so, and is true, while a purge runs. */
  const refusedWhileRunning = (): boolean => {
    if (running.current) toast.info("A purge is still running; try again once it has finished");
    return running.current;
  };

  /** The purge's preview, its refusal or its own confirmation, then the purge. */
  const askPurge = async ({ kind, id, onPurged }: PurgeOffer) => {
    if (refusedWhileRunning()) return;
    let scope;
    try {
      scope = await purgePreview(kind, id);
    } catch (err) {
      toast.error(`Couldn't tell what would be purged: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (scope.blocked) {
      toast.error(`Can't purge “${scope.name}” now: ${scope.blocked}`);
      return;
    }
    const also = [
      scope.kind !== "page" && scope.kind !== "chapter" && scope.chapters > 0 ? plural(scope.chapters, "chapter") : null,
      scope.kind === "series" && scope.volumes > 0 ? plural(scope.volumes, "volume") : null,
    ].filter(Boolean);
    const confirmed = await confirm({
      title: `Delete and purge “${scope.name}”?`,
      message: (
        <>
          {scope.pages > 0
            ? <>{plural(scope.pages, "page")} {scope.pages === 1 ? "is" : "are"} deleted for good: {scope.pages === 1 ? "its" : "their"} images, translations, lettering and publish history. They don't go back to the Inbox. </>
            : <>It has no pages. </>}
          {scope.kind === "series" && <>The series goes with {also.length > 0 ? `its ${also.join(" and ")}` : "it"}, its covers, notes and reviews, and everyone's reading progress in it. </>}
          {(scope.kind === "chapter" || scope.kind === "volume") && <>The {WHAT[scope.kind]}{also.length > 0 ? ` and its ${also.join(" and ")}` : ""} {also.length > 0 ? "go" : "goes"} too, with reviews and reading progress. </>}
          Copies elsewhere — Studio drafts, the same image in another chapter — are kept. This can't be undone.
        </>
      ),
      confirmLabel: "Delete and purge",
      danger: true,
    });
    if (!confirmed || refusedWhileRunning()) return;
    running.current = true;
    purgeM.mutate({ kind, id, onPurged, scope: scope.scope, name: scope.name });
  };

  const confirmDelete = async (options: ConfirmOptions, purge: PurgeOffer): Promise<boolean> => {
    // What this confirmation is about, fixed now: the caller's values are read once
    const offer = { ...purge };
    if (!can("admin")) return confirm(options);
    const choice = await choose({ ...options, alternative: { label: "Delete and purge…", danger: true } });
    if (choice === "alternative") void askPurge(offer);
    return choice === "confirm";
  };

  return { confirmDelete, purging: purgeM.isPending };
}
