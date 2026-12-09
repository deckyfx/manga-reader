/**
 * A delete button with "Delete and purge…" beside it, for an admin: the plain delete returns pages to the Inbox, the
 * purge removes them and their files for good (services/library-purge.ts). Anybody else gets the plain button alone.
 */
import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { purgeLibrary, purgePreview, type PurgeKind } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { useConfirm } from "./ConfirmDialog";
import { SplitButton } from "./SplitButton";
import { useToast } from "./Toast";

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const WHAT: Record<PurgeKind, string> = { page: "page", chapter: "chapter", volume: "volume", series: "series" };

export function DeleteWithPurge({ kind, id, name, disabled = false, onPurged, children }: {
  kind: PurgeKind;
  id: string | number;
  /** What it is called, for the menu's label. */
  name: string;
  disabled?: boolean;
  onPurged: () => void;
  /** The plain delete button. */
  children: ReactNode;
}) {
  const { can } = useAuth();
  const confirm = useConfirm();
  const toast = useToast();
  const purgeM = useMutation({
    mutationFn: () => purgeLibrary(kind, id),
    onSuccess: (done) => {
      toast.success(`Purged: ${plural(done.pages, "page")} removed for good`);
      if (done.folders_left > 0) toast.info(`${plural(done.folders_left, "folder")} couldn't be removed yet; the server removes them at its next start`);
      onPurged();
    },
    onError: (err) => toast.error(`Couldn't purge it: ${err.message}`),
  });
  if (!can("admin")) return <>{children}</>;

  const ask = async () => {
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
      kind !== "page" && kind !== "chapter" && scope.chapters > 0 ? plural(scope.chapters, "chapter") : null,
      kind === "series" && scope.volumes > 0 ? plural(scope.volumes, "volume") : null,
    ].filter(Boolean);
    const confirmed = await confirm({
      title: `Delete and purge “${scope.name}”?`,
      message: (
        <>
          {scope.pages > 0
            ? <>{plural(scope.pages, "page")} {scope.pages === 1 ? "is" : "are"} deleted for good: {scope.pages === 1 ? "its" : "their"} images, translations, lettering and publish history. They don't go back to the Inbox. </>
            : <>It has no pages. </>}
          {kind === "series" && <>The series goes with {also.length > 0 ? `its ${also.join(" and ")}` : "it"}, its covers, notes and reviews, and everyone's reading progress in it. </>}
          {(kind === "chapter" || kind === "volume") && <>The {WHAT[kind]}{also.length > 0 ? ` and its ${also.join(" and ")}` : ""} {also.length > 0 ? "go" : "goes"} too, with reviews and reading progress. </>}
          Copies elsewhere — Studio drafts, the same image in another chapter — are kept. This can't be undone.
        </>
      ),
      confirmLabel: "Delete and purge",
      danger: true,
    });
    if (confirmed) purgeM.mutate();
  };

  return (
    <SplitButton
      quiet
      label={`More ways to delete ${name}`}
      disabled={disabled || purgeM.isPending}
      actions={[{ key: "purge", label: "Delete and purge…", hint: kind === "page" ? "Remove the page and its files for good" : "Remove it with its pages and their files, for good", danger: true, onSelect: () => void ask() }]}
    >
      {children}
    </SplitButton>
  );
}
