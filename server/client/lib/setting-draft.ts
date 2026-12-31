/**
 * What a setting's field shows once a save it sent has succeeded. The field stays editable while the save is on its
 * way, so somebody may have typed again: that newer draft is theirs, kept with the field open (a secret's included),
 * and only the draft that was saved is cleared.
 */
export function afterSave(current: string | null, saved: string): { draft: string | null; editing: boolean } {
  const newer = current !== null && current !== saved;
  return newer ? { draft: current, editing: true } : { draft: null, editing: false };
}

