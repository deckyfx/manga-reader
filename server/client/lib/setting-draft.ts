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
 * typing began (`typedFor`), so the server writes them as one pair. Null when this page has seen them change since, and
 * the value would otherwise go with settings it wasn't typed for. A change this page hasn't seen yet is overwritten by
 * the pair, as any setting two admins save at once is: the last save wins, and it is a whole pair. Clearing goes alone:
 * it pairs nothing, so it can't put back what the page showed of the others.
 */
export function pairedSave(
  name: string,
  next: string,
  saveWith: Record<string, string> | undefined,
  typedFor: Record<string, string> | undefined,
): Record<string, string> | null {
  if (next === "" || !saveWith) return { [name]: next };
  const began = typedFor ?? saveWith;
  const keys = new Set([...Object.keys(saveWith), ...Object.keys(began)]);
  if ([...keys].some((key) => began[key] !== saveWith[key])) return null;
  return { ...began, [name]: next };
}
