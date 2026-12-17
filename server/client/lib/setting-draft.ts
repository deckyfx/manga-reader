/**
 * What a setting's field shows once a save it sent has succeeded. The field stays editable while the save is on its
 * way, so somebody may have typed again: that newer draft is theirs, kept with the field open (a secret's included),
 * and only the draft that was saved is cleared.
 */
export function afterSave(current: string | null, saved: string): { draft: string | null; editing: boolean } {
  const newer = current !== null && current !== saved;
  return newer ? { draft: current, editing: true } : { draft: null, editing: false };
}

/**
 * What a field's save sends: the value, with the other settings it belongs with (`saveWith`) as they were when its
 * typing began (`typedFor`). Null when those have changed since — another admin, another tab — so the value is never
 * paired with settings it wasn't typed for. Clearing goes alone: it pairs nothing, so it can't put back what the page
 * showed of the others.
 */
export function pairedSave(
  name: string,
  next: string,
  saveWith: Record<string, string> | undefined,
  typedFor: Record<string, string> | undefined,
): Record<string, string> | null {
  if (next === "" || !saveWith) return { [name]: next };
  const began = typedFor ?? saveWith;
  if (Object.keys(saveWith).some((key) => began[key] !== saveWith[key])) return null;
  return { ...began, [name]: next };
}
