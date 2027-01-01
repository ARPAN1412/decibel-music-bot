import dns from "node:dns";
import net from "node:net";
import { logger } from "./logger.js";

interface CachedDnsEntry {
  addresses: dns.LookupAddress[];
  freshUntil: number;
  staleUntil: number;
}

const FRESH_TTL_MS = 5 * 60_000; // 5 minutes fresh cache
const STALE_TTL_MS = 24 * 60 * 60_000; // 24 hours stale-while-revalidate safety net during host DNS outages
const PUBLIC_DNS_SERVERS = ["1.1.1.1", "8.8.8.8", "1.0.0.1", "8.8.4.4"];

const cache = new Map<string, CachedDnsEntry>();
const inFlight = new Map<string, Promise<dns.LookupAddress[]>>();
let installed = false;
let originalLookup: typeof dns.lookup = dns.lookup.bind(dns);
let keepaliveTimer: NodeJS.Timeout | null = null;
let refreshTimer: NodeJS.Timeout | null = null;

const publicResolver = new dns.promises.Resolver({ timeout: 2500, tries: 2 });
try {
  publicResolver.setServers(PUBLIC_DNS_SERVERS);
} catch {
  // Ignore if runtime restricts custom resolver servers
}

function normalizeAddresses(ips: string[]): dns.LookupAddress[] {
  const seen = new Set<string>();
  const out: dns.LookupAddress[] = [];
  for (const ip of ips) {
    const fam = net.isIP(ip);
    if ((fam === 4 || fam === 6) && !seen.has(ip)) {
      seen.add(ip);
      out.push({ address: ip, family: fam });
    }
  }
  return out;
}

async function resolveViaOs(hostname: string, timeoutMs = 1500): Promise<dns.LookupAddress[]> {
  return await new Promise<dns.LookupAddress[]>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`OS dns.lookup timed out for ${hostname}`));
      }
    }, timeoutMs);
    timer.unref();

    originalLookup(hostname, { family: 4, all: true }, (err, addresses) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (err || !Array.isArray(addresses) || addresses.length === 0) {
        reject(err || new Error(`OS dns.lookup returned empty for ${hostname}`));
        return;
      }
      resolve(addresses.map((a) => ({ address: a.address, family: a.family })));
    });
  });
}

async function resolveViaPublicUdp(hostname: string): Promise<dns.LookupAddress[]> {
  const ips = await publicResolver.resolve4(hostname);
  const normalized = normalizeAddresses(ips);
  if (normalized.length === 0) throw new Error(`UDP DNS returned no A records for ${hostname}`);
  return normalized;
}

/**
 * Tier-3 DNS fallback: Cloudflare DNS-over-HTTPS directly via literal IP 1.1.1.1 (TCP/443).
 * Works even when container /etc/resolv.conf AND UDP port 53 are completely stalled or broken!
 */
export async function resolveViaCloudflareDoH(hostname: string): Promise<dns.LookupAddress[]> {
  const url = `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`;
  const res = await fetch(url, {
    headers: { Accept: "application/dns-json" },
    signal: AbortSignal.timeout(3500),
  });
  if (!res.ok) throw new Error(`Cloudflare DoH HTTP ${res.status}`);
  const data = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
  const ips = (data.Answer || [])
    .filter((a) => a.type === 1 && typeof a.data === "string")
    .map((a) => a.data!);
  const normalized = normalizeAddresses(ips);
  if (normalized.length === 0) throw new Error(`DoH returned no A records for ${hostname}`);
  return normalized;
}

function storeCache(key: string, addresses: dns.LookupAddress[]): void {
  const now = Date.now();
  cache.set(key, {
    addresses,
    freshUntil: now + FRESH_TTL_MS,
    staleUntil: now + STALE_TTL_MS,
  });
}

async function resolveFresh(hostname: string): Promise<dns.LookupAddress[]> {
  const key = hostname.toLowerCase();
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    // Stage 1: Race OS lookup vs direct Cloudflare/Google UDP DNS (whichever replies first wins!)
    try {
      const winner = await Promise.any([resolveViaOs(hostname, 1500), resolveViaPublicUdp(hostname)]);
      storeCache(key, winner);
      return winner;
    } catch {
      // Stage 2: Pure HTTPS TCP/443 DoH fallback directly to literal IP 1.1.1.1 (zero OS DNS!)
      try {
        const doh = await resolveViaCloudflareDoH(hostname);
        storeCache(key, doh);
        logger.info("DNS", `Recovered ${hostname} via Cloudflare DoH (${doh[0].address})`);
        return doh;
      } catch (dohErr) {
        // Stage 3: Last-resort stale cache if we ever resolved this host earlier
        const stale = cache.get(key);
        if (stale && stale.addresses.length > 0) {
          logger.warn("DNS", `All live DNS paths failed for ${hostname}; serving cached IP ${stale.addresses[0].address}`);
          return stale.addresses;
        }
        throw dohErr;
      }
    }
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, promise);
  return promise;
}

function deliverResult(
  addresses: dns.LookupAddress[],
  wantAll: boolean,
  cb: (...args: any[]) => void
): void {
  if (wantAll) {
    cb(
      null,
      addresses.map((a) => ({ address: a.address, family: a.family }))
    );
  } else {
    cb(null, addresses[0].address, addresses[0].family);
  }
}

/**
 * Installs an IPv4-first, in-memory cached, multi-path (OS + UDP 1.1.1.1/8.8.8.8 + HTTPS DoH 1.1.1.1)
 * DNS lookup layer so cloud containers with flaky host DNS NEVER suffer `ENOTFOUND discord.com`
 * or >3s DNS stalls causing Discord "The application did not respond" (code 10062).
 */
export function installResilientDns(): void {
  if (installed) return;
  installed = true;

  try {
    dns.setDefaultResultOrder("ipv4first");
  } catch {
    // ignore
  }

  originalLookup = dns.lookup.bind(dns);

  const patchedLookup = function resilientLookup(
    hostname: string,
    optionsOrCb?: number | dns.LookupOptions | ((...args: any[]) => void),
    maybeCb?: (...args: any[]) => void
  ): void {
    let options: dns.LookupOptions = {};
    let callback: (...args: any[]) => void;

    if (typeof optionsOrCb === "function") {
      callback = optionsOrCb;
    } else if (typeof optionsOrCb === "number") {
      options = { family: optionsOrCb };
      callback = maybeCb!;
    } else {
      options = optionsOrCb || {};
      callback = maybeCb!;
    }

    // Bypass IP literals, localhost, or explicit IPv6-only requests
    if (
      !hostname ||
      hostname === "localhost" ||
      hostname.endsWith(".local") ||
      net.isIP(hostname) !== 0 ||
      options.family === 6
    ) {
      return (originalLookup as Function)(hostname, optionsOrCb, maybeCb);
    }

    const key = hostname.toLowerCase();
    const wantAll = Boolean(options.all);
    const now = Date.now();
    const cached = cache.get(key);

    if (cached && cached.addresses.length > 0 && now < cached.staleUntil) {
      // Trigger silent background refresh when past fresh TTL
      if (now >= cached.freshUntil && !inFlight.has(key)) {
        void resolveFresh(hostname).catch(() => {});
      }
      queueMicrotask(() => deliverResult(cached.addresses, wantAll, callback));
      return;
    }

    resolveFresh(hostname)
      .then((addresses) => deliverResult(addresses, wantAll, callback))
      .catch((err) => callback(err));
  };

  (dns as unknown as { lookup: unknown }).lookup = patchedLookup;
}

export function getCachedDnsAddresses(hostname: string): dns.LookupAddress[] | null {
  return cache.get(hostname.toLowerCase())?.addresses ?? null;
}

/**
 * Pre-warms critical hostnames at startup and maintains background DNS refresh + Discord HTTPS keepalive.
 */
export async function prewarmAndKeepAliveNetwork(extraHosts: string[] = []): Promise<void> {
  const hosts = [
    ...new Set([
      "discord.com",
      "gateway.discord.gg",
      "cdn.discordapp.com",
      "open.spotify.com",
      "www.youtube.com",
      ...extraHosts.filter((h) => Boolean(h) && net.isIP(h) === 0 && h !== "localhost"),
    ]),
  ];

  await Promise.allSettled(hosts.map((h) => resolveFresh(h)));
  const discordIps = getCachedDnsAddresses("discord.com");
  if (discordIps?.length) {
    logger.info("DNS", `Resilient DNS cache ready (discord.com -> ${discordIps[0].address}, ${cache.size} hosts cached)`);
  }

  // Silently refresh critical hostnames every 4 minutes so cache never goes cold
  if (!refreshTimer) {
    refreshTimer = setInterval(() => {
      for (const h of hosts) {
        void resolveFresh(h).catch(() => {});
      }
    }, 4 * 60_000);
    refreshTimer.unref();
  }

  // Keep Discord REST TLS/HTTP connection warm on free cloud containers so /play deferReply() stays <200ms!
  if (!keepaliveTimer) {
    keepaliveTimer = setInterval(() => {
      fetch("https://discord.com/api/v10/gateway", {
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }, 55_000);
    keepaliveTimer.unref();
  }
}

export function stopNetworkKeepAlive(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}
