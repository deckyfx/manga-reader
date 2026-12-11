import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Info, Loader2 } from "lucide-react";
import { getHealth } from "../api";
import { LoadFailure } from "../components/LoadFailure";
import { when } from "../lib/format";

/** Where the project lives; the releases and the licence are under it. */
const REPOSITORY = "https://github.com/deckyfx/manga-reader";

/** A commit as the build recorded it, less the `-dirty` a local build with uncommitted changes adds. */
const commitOf = (revision: string): string => revision.replace(/-dirty$/, "");

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5">
      <dt className="w-36 shrink-0 text-xs text-gray-400">{label}</dt>
      <dd className="min-w-0 text-sm text-gray-200">{children}</dd>
    </div>
  );
}

function Outbound({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 hover:underline">
      {children}
      <ExternalLink size={12} aria-hidden />
    </a>
  );
}

/**
 * Which Manga Reader this is: its version, the API it speaks, the Bun under it, when it started and the commit it was
 * built from. Everything here comes from `/health`, which answers anyone, so the page is open to anyone too.
 */
export function AboutPage() {
  const healthQ = useQuery({ queryKey: ["health"], queryFn: getHealth, staleTime: 60_000 });
  const health = healthQ.data;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <header className="flex items-center gap-3">
          <Info size={22} className="text-indigo-400" aria-hidden />
          <div>
            <h1 className="text-lg font-semibold text-gray-100">About Manga Reader</h1>
            <p className="text-sm text-gray-400">Which version this server runs, and where it comes from.</p>
          </div>
        </header>

        {healthQ.isLoading ? (
          <Loader2 size={16} className="animate-spin text-gray-500" />
        ) : healthQ.isError || !health ? (
          <LoadFailure message={healthQ.error?.message ?? "The server didn't say"} onRetry={() => void healthQ.refetch()} />
        ) : (
          <div className="overflow-hidden rounded-xl border border-gray-800 bg-gray-950">
            <dl className="divide-y divide-gray-800">
              <Row label="Server version">
                <span className="font-mono">{health.version.server}</span>
                <span className="ml-2 text-xs">
                  <Outbound href={`${REPOSITORY}/releases/tag/server-v${encodeURIComponent(health.version.server)}`}>release notes</Outbound>
                </span>
              </Row>
              <Row label="API version">
                <span className="font-mono">{health.api}</span>
                <span className="ml-2 text-xs text-gray-500">raised only when a change breaks the extension or the desktop app</span>
              </Row>
              <Row label="Bun">
                <span className="font-mono">{health.version.bun}</span>
              </Row>
              <Row label="Running since">{when(health.version.started_at)}</Row>
              <Row label="Built from">
                {health.version.revision ? (
                  <>
                    <Outbound href={`${REPOSITORY}/commit/${commitOf(health.version.revision)}`}>
                      <span className="font-mono">{commitOf(health.version.revision).slice(0, 12)}</span>
                    </Outbound>
                    {health.version.revision.endsWith("-dirty") && (
                      <span className="ml-2 text-xs text-amber-400">with changes that weren't committed</span>
                    )}
                  </>
                ) : (
                  <span className="text-gray-500">not recorded by this build</span>
                )}
              </Row>
            </dl>
          </div>
        )}

        <section className="space-y-2 rounded-xl border border-gray-800 bg-gray-900 p-5 text-sm text-gray-300">
          <h2 className="text-sm font-semibold text-gray-100">Source and licence</h2>
          <ul className="space-y-1.5">
            <li><Outbound href={REPOSITORY}>The repository on GitHub</Outbound></li>
            <li><Outbound href={`${REPOSITORY}/releases`}>Every release</Outbound></li>
          </ul>
          <p className="text-xs leading-relaxed text-gray-400">
            Manga Reader is free software under the{" "}
            <Outbound href={`${REPOSITORY}/blob/main/LICENSE`}>Mozilla Public License 2.0</Outbound>. It includes Dela
            Gothic One, cut down to the symbols lettering needs, under the SIL Open Font License 1.1; the server prints
            that licence in full with <code className="rounded bg-gray-800 px-1">--licenses</code>.
          </p>
        </section>
      </div>
    </div>
  );
}
