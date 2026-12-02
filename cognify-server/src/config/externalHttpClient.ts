import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
import axios from "axios";

/**
 * HTTP client for URLs that users supply (the workflow HTTP node).
 *
 * It refuses to connect to non-public addresses (SSRF guard). The check runs when
 * each socket is opened, so it also covers redirects, and it checks the address
 * that is actually dialled, so DNS rebinding cannot swap it afterwards.
 *
 * HTTP_NODE_ALLOWED_HOSTS lists exceptions as "host" or "host:port", comma
 * separated, for operators who need to call a private service.
 */

const blockedV4 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  blockedV4.addSubnet(address, prefix, "ipv4");
}
blockedV4.addAddress("168.63.129.16", "ipv4"); // Azure platform endpoint

// IPv6 is the reverse: only global unicast is allowed, minus ranges that embed
// or tunnel other addresses. This rejects ::1, fc00::/7, fe80::/10, ::ffff:0:0/96.
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new net.BlockList();
blockedV6.addSubnet("2001::", 32, "ipv6"); // Teredo
blockedV6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
blockedV6.addSubnet("2002::", 16, "ipv6"); // 6to4

export function isPublicAddress(address: string): boolean {
  switch (net.isIP(address)) {
    case 4:
      return !blockedV4.check(address, "ipv4");
    case 6:
      return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
    default:
      return false;
  }
}

function isAllowedHost(host: string, port: string | number): boolean {
  const entries = (process.env.HTTP_NODE_ALLOWED_HOSTS || "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const name = host.toLowerCase();
  return entries.includes(name) || entries.includes(`${name}:${port}`);
}

// The resolved address is left out of the message: run errors are shown to users.
function blockedError(host: string): Error {
  return Object.assign(new Error(`Blocked request to non-public address: ${host}`), { code: "ERR_BLOCKED_ADDRESS" });
}

const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(blockedError(hostname), "");
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

function guard<T extends http.Agent>(agent: T): T {
  const target = agent as any;
  const connect = target.createConnection.bind(agent);
  target.createConnection = (options: any, callback: (err: Error | null) => void) => {
    const host = String(options.host || options.hostname || "localhost");
    if (isAllowedHost(host, options.port)) return connect(options, callback);
    // Node skips the lookup function for IP literals, so check those here.
    if (net.isIP(host)) {
      if (isPublicAddress(host)) return connect(options, callback);
      process.nextTick(callback, blockedError(host));
      return undefined;
    }
    return connect({ ...options, lookup: publicLookup }, callback);
  };
  return agent;
}

const agentOptions: http.AgentOptions = { keepAlive: true, maxSockets: 100, maxFreeSockets: 20, timeout: 30000 };

export const externalHttpClient = axios.create({
  httpAgent: guard(new http.Agent(agentOptions)),
  httpsAgent: guard(new https.Agent(agentOptions)),
  // An environment proxy would resolve the target itself and bypass the guard.
  proxy: false,
  timeout: 15000,
});

externalHttpClient.interceptors.request.use((config) => {
  const { protocol } = new URL(config.url || "");
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`HTTP node only supports http and https URLs, got ${protocol}`);
  }
  return config;
});
