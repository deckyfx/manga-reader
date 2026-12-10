/**
 * The links to print for setting a server up: one per address it can be reached on, each carrying the setup key in
 * its fragment (which a browser never sends, so the key stays out of every request line and log).
 *
 * A server bound to every interface (`0.0.0.0`, `::`) is reached by `localhost` on its own machine and by each of the
 * machine's network addresses from elsewhere, so it gets a link for each. Inside a container those addresses are the
 * container's, which nothing outside can use: there the link is `localhost`, with a word about the host's address and
 * the published port instead.
 *
 * Pure apart from its default interface table, and free of side effects on import: the setup path uses it before the
 * server's imports run.
 */
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** The machine's interfaces as `os.networkInterfaces()` reports them, or a stand-in in a test. */
export type InterfaceTable = Record<string, NetworkInterfaceInfo[] | undefined>;

/** Whether a host means every interface rather than one. */
export const isEveryInterface = (hostname: string): boolean => hostname === "0.0.0.0" || hostname === "::" || hostname === "[::]";

/** A host as it goes in a URL: an IPv6 literal in brackets. */
const urlHost = (host: string): string => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/**
 * Interfaces that container runtimes and virtual machines make on the host (Docker's bridges, their veth pairs,
 * libvirt, Kubernetes networks, LXC, Podman): their addresses lead into those networks, never to another device, and
 * a machine running Docker can have a dozen of them.
 */
const VIRTUAL_BRIDGE = /^(docker\d+|br-[0-9a-f]{12}$|veth|virbr\d|cni\d|flannel\.|podman\d|lxcbr\d|lxdbr\d)/;

/** Node has reported the family as both "IPv4" and 4. */
const isV4 = (entry: NetworkInterfaceInfo): boolean => entry.family === "IPv4" || (entry.family as string | number) === 4;

/** An IPv6 address a browser elsewhere can use: not link-local (fe80::/10), which needs a zone to mean anything. */
const usableV6 = (entry: NetworkInterfaceInfo): boolean => !isV4(entry) && !/^fe[89ab]/i.test(entry.address);

/**
 * The hosts a browser can use: for every interface, `localhost` and each non-loopback IPv4 address of a real network
 * (a LAN, or a VPN such as Tailscale), else the one bound. IPv6 addresses only for a server bound to `::` on a machine
 * with no IPv4 network: otherwise they would only repeat, longer, a way in the IPv4 ones already give.
 */
export function reachableHosts(hostname: string, interfaces: InterfaceTable = networkInterfaces()): string[] {
  if (!isEveryInterface(hostname)) return [hostname];
  const entries = Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL_BRIDGE.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((entry) => !entry.internal);
  let addresses = entries.filter(isV4).map((entry) => entry.address);
  if (addresses.length === 0 && hostname !== "0.0.0.0") addresses = entries.filter(usableV6).map((entry) => entry.address);
  return ["localhost", ...new Set(addresses)];
}

/** What to print: the links, and a note when the links alone would mislead. */
export interface SetupLinks {
  links: string[];
  note: string | null;
}

/**
 * The links for a setup page at `path` on a server bound to `hostname`:`port`, each with `#key=` and the setup key.
 * `container` replaces the container's own addresses with a note about the host's.
 */
export function setupLinks(options: {
  hostname: string;
  port: number;
  key: string;
  path?: string;
  container?: boolean;
  interfaces?: InterfaceTable;
}): SetupLinks {
  const { hostname, port, key, path = "/", container = false, interfaces } = options;
  const link = (host: string): string => `http://${urlHost(host)}:${port}${path}#key=${key}`;
  if (container) {
    return {
      links: [link("localhost")],
      note: "This runs in a container, so its own addresses don't reach it from outside: from another device, use the host's address and the port compose publishes (3579 unless MANGA_READER_PORT says otherwise).",
    };
  }
  return { links: reachableHosts(hostname, interfaces).map((host) => link(host)), note: null };
}
