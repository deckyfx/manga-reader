/**
 * A saved profile reaching the account the client holds (client/lib/profile-cache.ts): only the saving card's fields,
 * only into the account that saved, and not undone by a read of the account that started while the save was out.
 */
import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { holdAccountReads, publishProfile, type Me } from "../client/lib/profile-cache";

type User = NonNullable<Me["user"]>;

const user = (id: number, fields: Partial<User> = {}): User => ({
  id, username: `user${id}`, display_name: null, role: "reader", show_adult: false, resource_monitor: true,
  disabled: false, email: null, avatar: null, last_seen_at: null, created_at: "2026-12-11T00:00:00Z", ...fields,
}) as User;

const me = (u: User): Me => ({ user: u, via: "session", factors: [], needs_setup: false, registration_enabled: false, oidc: null }) as Me;
const NEW = { large: "/auth/api/avatars/1-00000000000000aa.webp", small: "/auth/api/avatars/1-00000000000000aa-64.webp" };
const cached = (qc: QueryClient) => qc.getQueryData<Me>(["me"])?.user;

test("writes only the saving card's fields, keeping what another card or a switch saved", async () => {
  const qc = new QueryClient();
  qc.setQueryData(["me"], me(user(1, { display_name: "Saved by the name card", show_adult: true })));
  await publishProfile(qc, 1, { avatar: NEW });
  expect(cached(qc)).toMatchObject({ avatar: NEW, display_name: "Saved by the name card", show_adult: true });
});

test("an answer for an account that is no longer the one signed in changes nothing", async () => {
  const qc = new QueryClient();
  // A signed out, B signed in, and then A's save answered
  qc.setQueryData(["me"], me(user(2, { display_name: "B", email: "b@example.com" })));
  await publishProfile(qc, 1, { display_name: "A", email: "a@example.com" });
  expect(cached(qc)).toMatchObject({ id: 2, display_name: "B", email: "b@example.com" });
});

test("a read of the account started while the save was out doesn't put the old picture back", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], me(user(1)));
  // The save begins: reads on their way are held back
  await holdAccountReads(qc);
  // Then a refetch starts (a refocus), reading the account as it was before the save lands on the server
  let answer!: (value: Me) => void;
  const read = qc.fetchQuery({ queryKey: ["me"], queryFn: () => new Promise<Me>((resolve) => { answer = resolve; }), staleTime: 0 }).catch(() => null);
  await Bun.sleep(0);
  // The save answers while that read is still out
  await publishProfile(qc, 1, { avatar: NEW });
  answer(me(user(1)));
  await read;
  await Bun.sleep(0);
  expect(cached(qc)?.avatar).toEqual(NEW);
});

test("an answer for an account no longer signed in leaves the new account's reads alone", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], me(user(2, { display_name: "B" })));
  // B's page reads B's account
  let answer!: (value: Me) => void;
  const read = qc.fetchQuery({ queryKey: ["me"], queryFn: () => new Promise<Me>((resolve) => { answer = resolve; }), staleTime: 0 }).catch(() => null);
  await Bun.sleep(0);
  // A's save answers while it is out: not B's, so B's read is not cancelled
  await publishProfile(qc, 1, { display_name: "A" });
  answer(me(user(2, { display_name: "B, renamed elsewhere" })));
  await read;
  expect(cached(qc)?.display_name).toBe("B, renamed elsewhere");
});
