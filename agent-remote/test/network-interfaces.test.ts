import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  classifyNetworkInterfaces,
  parseTailscaleStatusJson,
  probeNetworkInterfaces,
  probeTailscaleStatus,
  type ProbeNetworkInterfacesResult,
} from "../src/network/interfaces.ts";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const COMPILED_BIN = path.join(PACKAGE_ROOT, "dist", "agent-remote");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("net-interfaces classification and Tailscale probing", () => {
  test("parseTailscaleStatusJson extracts IPv4 TailscaleIPs and strips trailing dot from Self.DNSName", () => {
    const raw = JSON.stringify({
      TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"],
      Self: {
        TailscaleIPs: ["100.101.102.103", "100.64.0.9"],
        DNSName: "devbox.tail1234.ts.net.",
      },
    });
    const parsed = parseTailscaleStatusJson(raw);
    expect(parsed).toEqual({
      tailscaleIps: ["100.101.102.103", "100.64.0.9"],
      magicDnsName: "devbox.tail1234.ts.net",
    });

    expect(parseTailscaleStatusJson("not-json")).toBeNull();
    expect(parseTailscaleStatusJson("{}")).toBeNull();
  });

  test("classifyNetworkInterfaces categorizes loopback, all, tailscale, lan, and public without duplicates", () => {
    const fakeNics: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
      tailscale0: [
        {
          address: "100.88.1.5",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.88.1.5/32",
        },
      ],
      utun4: [
        {
          address: "100.77.2.6",
          netmask: "255.255.255.255",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "100.77.2.6/32",
        },
      ],
      eth0: [
        {
          address: "192.168.1.42",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.168.1.42/24",
        },
        // Duplicate IP should be deduplicated
        {
          address: "192.168.1.42",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "192.168.1.42/24",
        },
        {
          address: "203.0.113.55",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "203.0.113.55/24",
        },
        {
          address: "fe80::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "fe80::1/64",
          scopeid: 2,
        },
      ],
      en1: [
        {
          address: "10.0.0.15",
          netmask: "255.0.0.0",
          family: "IPv4",
          mac: "11:22:33:44:55:66",
          internal: false,
          cidr: "10.0.0.15/8",
        },
        {
          address: "169.254.10.20",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "11:22:33:44:55:66",
          internal: false,
          cidr: "169.254.10.20/16",
        },
      ],
      docker0: [
        {
          address: "172.17.0.1",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "02:42:ac:11:00:01",
          internal: false,
          cidr: "172.17.0.1/16",
        },
      ],
      "br-deadbeef1234": [
        {
          address: "172.18.0.1",
          netmask: "255.255.0.0",
          family: "IPv4",
          mac: "02:42:ac:12:00:01",
          internal: false,
          cidr: "172.18.0.1/16",
        },
      ],
      veth9988aabb: [
        {
          address: "10.200.0.1",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "02:42:0a:c8:00:01",
          internal: false,
          cidr: "10.200.0.1/24",
        },
      ],
    };

    const result = classifyNetworkInterfaces(fakeNics, {
      tailscaleIps: ["100.88.1.5"],
      magicDnsName: "workstation.tail99.ts.net",
    });

    const byAddress = new Map(result.interfaces.map((i) => [i.address, i]));
    expect(byAddress.get("127.0.0.1")?.kind).toBe("loopback");
    expect(byAddress.get("0.0.0.0")?.kind).toBe("all");
    expect(byAddress.get("100.88.1.5")?.kind).toBe("tailscale");
    expect(byAddress.get("100.88.1.5")?.magicDnsName).toBe("workstation.tail99.ts.net");
    expect(byAddress.get("100.77.2.6")?.kind).toBe("tailscale");
    expect(byAddress.get("192.168.1.42")?.kind).toBe("lan");
    expect(byAddress.get("10.0.0.15")?.kind).toBe("lan");
    expect(byAddress.get("203.0.113.55")?.kind).toBe("public");
    // Link-local 169.254.x.x and virtual container bridges are skipped
    expect(byAddress.has("169.254.10.20")).toBe(false);
    expect(byAddress.has("172.17.0.1")).toBe(false);
    expect(byAddress.has("172.18.0.1")).toBe(false);
    expect(byAddress.has("10.200.0.1")).toBe(false);
    // Deduplicated
    expect(result.interfaces.filter((i) => i.address === "192.168.1.42").length).toBe(1);
  });

  test("silently degrades when tailscale binary is not installed on PATH", async () => {
    const emptyBinDir = makeTempDir("ar-no-tailscale-path-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBinDir;
    try {
      const tsStatus = await probeTailscaleStatus(500);
      expect(tsStatus).toBeNull();

      const res = await probeNetworkInterfaces();
      expect(res.interfaces.some((i) => i.kind === "loopback" && i.address === "127.0.0.1")).toBe(
        true,
      );
      expect(res.interfaces.some((i) => i.kind === "all" && i.address === "0.0.0.0")).toBe(true);
    } finally {
      if (prevPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = prevPath;
      }
    }
  });
});

describe("compiled dist/agent-remote net-interfaces in empty /tmp", () => {
  test("compiled binary runs net-interfaces --json cleanly from empty /tmp", async () => {
    if (!fs.existsSync(COMPILED_BIN)) {
      const buildProc = Bun.spawnSync(["bun", "run", "compile"], {
        cwd: PACKAGE_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildProc.exitCode).toBe(0);
    }

    const emptyCwd = makeTempDir("ar-compiled-empty-cwd-");

    const netProc = Bun.spawnSync([COMPILED_BIN, "net-interfaces", "--json"], {
      cwd: emptyCwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(netProc.exitCode).toBe(0);
    const netParsed = JSON.parse(netProc.stdout.toString("utf8")) as ProbeNetworkInterfacesResult;
    expect(Array.isArray(netParsed.interfaces)).toBe(true);
    expect(
      netParsed.interfaces.some((i) => i.kind === "loopback" && i.address === "127.0.0.1"),
    ).toBe(true);
    expect(netParsed.interfaces.some((i) => i.kind === "all" && i.address === "0.0.0.0")).toBe(
      true,
    );
  });
});
