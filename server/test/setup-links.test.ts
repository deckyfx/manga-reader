/**
 * The links a setup prints: one for each address a browser can use, each with the setup key in its fragment.
 */
import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { reachableHosts, setupLinks, type InterfaceTable } from "@/setup/links";

/** An interface entry as Node reports one. */
function entry(address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo {
  const base = { address, netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::", mac: "00:00:00:00:00:00", internal, cidr: null };
  return family === "IPv4" ? { ...base, family } : { ...base, family, scopeid: 0 };
}

/** A laptop: loopback, Wi-Fi with both families, a VPN, Docker's and libvirt's bridges, and an interface that is down. */
const table: InterfaceTable = {
  lo: [entry("127.0.0.1", "IPv4", true), entry("::1", "IPv6", true)],
  wlp2s0: [entry("192.168.1.23", "IPv4"), entry("fe80::1c2b:3a4d", "IPv6")],
  tailscale0: [entry("100.64.0.2", "IPv4")],
  docker0: [entry("172.17.0.1", "IPv4")],
  "br-3f2a9c1d7e4b": [entry("172.18.0.1", "IPv4")],
  veth1a2b: [entry("169.254.3.4", "IPv4")],
  virbr0: [entry("192.168.122.1", "IPv4")],
  down0: undefined,
};

describe("the addresses a setup link is printed for", () => {
  test("every interface: localhost, then each network IPv4 address, never loopback or IPv6", () => {
    expect(reachableHosts("0.0.0.0", table)).toEqual(["localhost", "192.168.1.23", "100.64.0.2"]);
    expect(reachableHosts("::", table)).toEqual(["localhost", "192.168.1.23", "100.64.0.2"]);
  });

  test("container and VM bridges on the host lead nowhere another device can use, so they are left out", () => {
    const listed = reachableHosts("0.0.0.0", table);
    for (const bridge of ["172.17.0.1", "172.18.0.1", "169.254.3.4", "192.168.122.1"]) expect(listed).not.toContain(bridge);
  });

  test("a bridge somebody named for their LAN is a LAN, whatever Docker calls its own", () => {
    const hosts = reachableHosts("0.0.0.0", { "br-lan": [entry("192.168.8.1", "IPv4")], "br-0123456789ab": [entry("172.19.0.1", "IPv4")] });
    expect(hosts).toEqual(["localhost", "192.168.8.1"]);
  });

  test("an IPv6-only machine bound to :: gets its usable IPv6 addresses, in brackets; never link-local", () => {
    const v6only: InterfaceTable = {
      lo: [entry("::1", "IPv6", true)],
      eth0: [entry("2001:db8::23", "IPv6"), entry("fe80::1", "IPv6")],
    };
    expect(reachableHosts("::", v6only)).toEqual(["localhost", "2001:db8::23"]);
    expect(setupLinks({ hostname: "::", port: 3579, key: "K3y", interfaces: v6only }).links)
      .toEqual(["http://localhost:3579/#key=K3y", "http://[2001:db8::23]:3579/#key=K3y"]);
    // Bound to IPv4 only, an IPv6 address doesn't reach it
    expect(reachableHosts("0.0.0.0", v6only)).toEqual(["localhost"]);
    // And with IPv4 there, IPv6 would only repeat the way in, longer
    expect(reachableHosts("::", { ...v6only, wlan0: [entry("192.168.1.5", "IPv4")] })).toEqual(["localhost", "192.168.1.5"]);
  });

  test("an address that appears twice is listed once", () => {
    expect(reachableHosts("0.0.0.0", { a: [entry("10.0.0.5", "IPv4")], b: [entry("10.0.0.5", "IPv4")] })).toEqual(["localhost", "10.0.0.5"]);
  });

  test("a machine with no network still has localhost", () => {
    expect(reachableHosts("0.0.0.0", { lo: [entry("127.0.0.1", "IPv4", true)] })).toEqual(["localhost"]);
  });

  test("one interface bound: that one alone", () => {
    expect(reachableHosts("127.0.0.1", table)).toEqual(["127.0.0.1"]);
    expect(reachableHosts("192.168.1.23", table)).toEqual(["192.168.1.23"]);
  });
});

describe("the links", () => {
  test("each carries the key in its fragment, on the page's path", () => {
    expect(setupLinks({ hostname: "0.0.0.0", port: 3580, key: "K3y", interfaces: table })).toEqual({
      links: ["http://localhost:3580/#key=K3y", "http://192.168.1.23:3580/#key=K3y", "http://100.64.0.2:3580/#key=K3y"],
      note: null,
    });
    expect(setupLinks({ hostname: "127.0.0.1", port: 3579, key: "K3y", path: "/setup", interfaces: table }).links)
      .toEqual(["http://127.0.0.1:3579/setup#key=K3y"]);
    expect(setupLinks({ hostname: "::1", port: 3579, key: "K3y", interfaces: table }).links).toEqual(["http://[::1]:3579/#key=K3y"]);
  });

  test("in a container, its own addresses are left out and the host's are pointed to", () => {
    const { links, note } = setupLinks({ hostname: "0.0.0.0", port: 3579, key: "K3y", container: true, interfaces: table });
    expect(links).toEqual(["http://localhost:3579/#key=K3y"]);
    expect(note).toContain("host's address");
    expect(note).toContain("MANGA_READER_PORT");
  });
});
