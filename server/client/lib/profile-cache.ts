/**
 * How a saved profile reaches the signed-in account the client holds (`["me"]`), which the sidebar, the account page
 * and every role check read.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { Account, getMe } from "../api";

export type Me = Awaited<ReturnType<typeof getMe>>;

/** The fields a profile card saves, which it alone writes into the account. */
export type ProfileFields = Partial<Pick<Account, "display_name" | "email" | "avatar">>;

/**
 * A read of the account on its way would answer with what it was before a save, and land over it. Called before a
 * save, as the switches on the account page are, and again once it is saved: a read started while the save was out
 * (a refocus, a remount) read the account as it was, and is cancelled rather than let land after the saved fields.
 */
export const holdAccountReads = (qc: QueryClient): Promise<void> => qc.cancelQueries({ queryKey: ["me"], exact: true });

/** Whether the account the client holds is `userId`'s. */
const isSignedIn = (qc: QueryClient, userId: number): boolean => qc.getQueryData<Me>(["me"])?.user?.id === userId;

/**
 * Publishes a save into the signed-in account: the fields one card owns, and only those — the picture card its
 * `avatar`, the name card its `display_name` and `email`. An answer also carries the fields it read before another
 * card saved, and writing those back would undo that card's save, whichever finished first. Only into the account
 * that saved (`userId`): an answer arriving after a sign-out and somebody else's sign-in is theirs no longer, and
 * would put one person's name and email on another's page. Nor are reads cancelled for such an answer: the reads on
 * their way are the new account's own, and cancelling them would leave its page without its account.
 */
export async function publishProfile(qc: QueryClient, userId: number, fields: ProfileFields): Promise<void> {
  if (!isSignedIn(qc, userId)) return;
  await holdAccountReads(qc);
  qc.setQueryData<Me>(["me"], (me) => (me?.user && me.user.id === userId ? { ...me, user: { ...me.user, ...fields } } : me));
  // Reviews show the name and picture beside them
  void qc.invalidateQueries({ queryKey: ["reviews"] });
}
