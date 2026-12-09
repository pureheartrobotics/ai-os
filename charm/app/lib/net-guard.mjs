/**
 * Fetching a URL that the user supplied. *
 * A user can paste a calendar "secret address". The server then fetches it, which
 * makes the server an SSRF proxy unless the destination is checked properly.
 *
 * Checking the hostname text is not enough:
 *   - "evil.example" can resolve to 169.254.169.254 (cloud metadata);
 *   - a name can resolve to a public address for our check and a private one a
 *     moment later for the real request (DNS rebinding);
 *   - the first response can be a redirect to an internal address.
 *
 * So we resolve the name ourselves, refuse the request if ANY resolved address is
 * not public, and then *pin* the connection to the address we validated. Node's
 * `lookup` option lets us do that, so the address cannot change between check and
 * connect, and TLS still validates the certificate against the hostname.
 *
 * Redirects are followed by hand, at most MAX_REDIRECTS hops, each validated the
 * same way before it is contacted.
 */
import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { promisify } from "node:util";

const lookupAll = promisify(dnsLookup);

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 12_000;

/** Parse "a.b.c.d" into four octets, or null. */
function parseIPv4(text) {
  const parts = String(text).split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return nums;
}

/** Expand an IPv6 address into eight 16-bit groups, or null. */
function parseIPv6(text) {
  let address = String(text).trim().toLowerCase();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  // Strip a zone id: fe80::1%eth0.
  const zone = address.indexOf("%");
  if (zone !== -1) address = address.slice(0, zone);
  if (!address.includes(":")) return null;

  // A trailing dotted quad (::ffff:1.2.3.4) becomes two groups.
  let tail = [];
  const lastColon = address.lastIndexOf(":");
  const maybeV4 = address.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = parseIPv4(maybeV4);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    address = address.slice(0, lastColon + 1);
    if (address.endsWith(":")) address = address.slice(0, -1);
    if (address.endsWith("::")) address = address.slice(0, -1);
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;

  const toGroups = (chunk) =>
    chunk
      .split(":")
      .filter((piece) => piece !== "")
      .map((piece) => (/^[0-9a-f]{1,4}$/.test(piece) ? parseInt(piece, 16) : NaN));

  const head = halves[0] ? toGroups(halves[0]) : [];
  const back = halves.length === 2 && halves[1] ? toGroups(halves[1]) : [];
  if ([...head, ...back].some((n) => Number.isNaN(n))) return null;

  const groups = [...head, ...tail, ...back];
  if (halves.length === 2) {
    const fill = 8 - groups.length;
    if (fill < 0) return null;
    // The embedded dotted-quad is the tail of the address, so it comes last:
    // ::ffff:1.2.3.4 is [0,0,0,0,0,0xffff,0x0102,0x0304].
    return [...head, ...new Array(fill).fill(0), ...back, ...tail].slice(0, 8);
  }
  return groups.length === 8 ? groups : null;
}

/** True when this address belongs to a network we must never contact. */
export function isBlockedAddress(address) {
  const raw = String(address || "").trim();
  if (!raw) return true;

  const v4 = parseIPv4(raw);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // "this network"
    if (a === 10) return true; // private
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local, incl. 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
    if (a === 192 && b === 0) return true; // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51) return true; // documentation
    if (a === 203 && b === 0) return true; // documentation
    if (a >= 224) return true; // multicast, reserved, broadcast
    return false;
  }

  const v6 = parseIPv6(raw);
  if (!v6) return true; // unparseable: treat as unsafe

  const allZero = v6.every((g) => g === 0);
  if (allZero) return true; // ::
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true; // ::1

  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96): judge the v4 inside.
  const embedded = (prefixGroups) => {
    const head = v6.slice(0, prefixGroups);
    if (!head.every((g) => g === 0)) return null;
    const dotted = `${v6[6] >> 8}.${v6[6] & 0xff}.${v6[7] >> 8}.${v6[7] & 0xff}`;
    return dotted;
  };
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    return isBlockedAddress(embedded(5));
  }
  if (v6[0] === 0x64 && v6[1] === 0xff9b && v6.slice(2, 6).every((g) => g === 0)) {
    return isBlockedAddress(embedded(6));
  }

  const top = v6[0];
  if ((top & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((top & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((top & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (top === 0x2001 && v6[1] === 0x0db8) return true; // 2001:db8::/32 docs

  return false;
}

/** Reject a URL before any DNS work: scheme, credentials, port, hostname shape. */
export function validateUrlShape(raw, { allowHttp = false } = {}) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    return { ok: false, reason: "not-a-url" };
  }
  const okScheme = allowHttp ? ["http:", "https:"] : ["https:"];
  if (!okScheme.includes(url.protocol)) {
    return { ok: false, reason: allowHttp ? "http-required" : "https-required" };
  }
  if (url.username || url.password) return { ok: false, reason: "no-credentials-in-url" };
  if (url.port && url.port !== "443" && !(allowHttp && url.port === "80")) {
    return { ok: false, reason: "non-standard-port" };
  }
  const host = url.hostname;
  // A bare name like "calendar" resolves inside our network.
  if (!host.includes(".") && !host.startsWith("[")) {
    return { ok: false, reason: "private-host" };
  }
  if (/\.(local|internal|localhost)$/i.test(host)) {
    return { ok: false, reason: "private-host" };
  }
  // A literal address is checked directly, without DNS.
  if (parseIPv4(host) || parseIPv6(host)) {
    if (isBlockedAddress(host)) return { ok: false, reason: "private-address" };
  }
  return { ok: true, url };
}

/**
 * Resolve a hostname and refuse it unless every address it maps to is public.
 * Checking all of them matters: we pin one, but a hostile resolver can rotate.
 */
export async function resolvePublicHost(hostname, { lookup = lookupAll } = {}) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "");
  if (parseIPv4(host) || parseIPv6(host)) {
    return isBlockedAddress(host)
      ? { ok: false, reason: "private-address" }
      : { ok: true, addresses: [{ address: host, family: host.includes(":") ? 6 : 4 }] };
  }

  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    return { ok: false, reason: "dns-failed" };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: "dns-empty" };
  }
  if (records.some((r) => isBlockedAddress(r.address))) {
    // One private answer is enough to refuse: we cannot be sure which one the
    // connection would have used.
    return { ok: false, reason: "private-address" };
  }
  return { ok: true, addresses: records };
}

/**
 * The `lookup` callback that pins a connection.
 *
 * Exported so it can be tested: Node sometimes asks for every address
 * (`{ all: true }`), and answering with the single-address form in that case
 * makes the request fail with ERR_INVALID_IP_ADDRESS — which silently broke
 * every calendar feed once.
 */
export function pinnedLookup(address, family) {
  return (_host, lookupOptions, callback) => {
    if (lookupOptions && typeof lookupOptions === "object" && lookupOptions.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

/** One HTTPS request to a pinned address, with a hard size cap. */
function requestPinned({ url, address, family, timeoutMs, maxBytes, headers }) {
  return new Promise((resolve) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const options = {
      protocol: url.protocol,
      hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { Accept: "*/*", "User-Agent": "charm/1.0", ...headers },
      // Pin the connection to the address we validated. TLS still verifies the
      // certificate against the hostname through `servername`.
      lookup: pinnedLookup(address, family),
      servername: hostname,
    };

    const req = httpsRequest(options, (res) => {
      const status = res.statusCode || 0;
      const location = res.headers.location;

      // Redirects are handled by the caller, so it can re-validate the target.
      if (status >= 300 && status < 400 && location) {
        res.resume();
        resolve({ status, redirect: location, headers: res.headers });
        return;
      }

      const chunks = [];
      let size = 0;
      let aborted = false;

      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          aborted = true;
          res.destroy();
          resolve({ status: 413, reason: "too-large" });
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (aborted) return;
        resolve({
          status,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.on("error", () => resolve({ status: 0, reason: "read-failed" }));
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: 0, reason: "timeout" });
    });
    req.on("error", (e) => {
      const code = e?.code === "ENOTFOUND" ? "dns-failed" : "fetch-failed";
      resolve({ status: 0, reason: code });
    });
    req.end();
  });
}

/**
 * Fetch a user-supplied URL safely.
 *
 * @returns {{ ok: true, status: number, body: string, finalUrl: string }
 *          | { ok: false, reason: string }}
 */
export async function safeFetch(
  rawUrl,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = 2 * 1024 * 1024,
    headers = {},
    lookup,
    requestImpl = requestPinned,
  } = {}
) {
  let current = String(rawUrl || "").trim();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const shape = validateUrlShape(current);
    if (!shape.ok) return { ok: false, reason: shape.reason };

    const resolved = await resolvePublicHost(shape.url.hostname, { lookup });
    if (!resolved.ok) return { ok: false, reason: resolved.reason };

    const first = resolved.addresses[0];
    const response = await requestImpl({
      url: shape.url,
      address: first.address,
      family: first.family,
      timeoutMs,
      maxBytes,
      headers,
    });

    if (response.redirect) {
      let next;
      try {
        next = new URL(response.redirect, shape.url).toString();
      } catch {
        return { ok: false, reason: "bad-redirect" };
      }
      // Loop again: the new target is validated and resolved from scratch.
      current = next;
      continue;
    }

    if (response.reason) return { ok: false, reason: response.reason };
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, reason: `http-${response.status}` };
    }
    return { ok: true, status: response.status, body: response.body, finalUrl: current };
  }

  return { ok: false, reason: "too-many-redirects" };
}
