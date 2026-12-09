import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isBlockedAddress,
  pinnedLookup,
  resolvePublicHost,
  safeFetch,
  validateUrlShape,
} from "../lib/net-guard.mjs";

test("private and metadata IPv4 ranges are blocked", () => {
  const blocked = [
    "0.0.0.0",
    "10.1.2.3",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254", // cloud metadata
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "100.64.0.1", // carrier-grade NAT
    "192.0.0.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "255.255.255.255",
  ];
  for (const address of blocked) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("public IPv4 addresses are allowed", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "142.250.72.14", "172.15.0.1", "172.32.0.1"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test("loopback, link-local and unique-local IPv6 are blocked", () => {
  const blocked = [
    "::",
    "::1",
    "fe80::1",
    "fe80::1%eth0",
    "fc00::1",
    "fd12:3456:789a::1",
    "ff02::1",
    "2001:db8::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
  ];
  for (const address of blocked) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test("public IPv6 addresses are allowed", () => {
  for (const address of ["2001:4860:4860::8888", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test("unparseable addresses are treated as unsafe", () => {
  for (const value of ["", "not-an-address", "999.1.1.1", "::gggg"]) {
    assert.equal(isBlockedAddress(value), true, JSON.stringify(value));
  }
});

test("URL shape rejects bad schemes, credentials and odd ports", () => {
  const cases = {
    "http://example.com/x.ics": "https-required",
    "ftp://example.com/x.ics": "https-required",
    "https://user:pass@example.com/x.ics": "no-credentials-in-url",
    "https://example.com:8443/x.ics": "non-standard-port",
    "https://localhost/x.ics": "private-host",
    "https://printer.local/x.ics": "private-host",
    "https://intranet.internal/x.ics": "private-host",
    "https://127.0.0.1/x.ics": "private-address",
    "https://[::1]/x.ics": "private-address",
    "nonsense": "not-a-url",
  };
  for (const [url, reason] of Object.entries(cases)) {
    const result = validateUrlShape(url);
    assert.equal(result.ok, false, url);
    assert.equal(result.reason, reason, url);
  }
});

test("URL shape accepts a normal public https URL", () => {
  const result = validateUrlShape("https://calendar.google.com/calendar/ical/x/basic.ics");
  assert.equal(result.ok, true);
  assert.equal(result.url.hostname, "calendar.google.com");
});

test("a hostname resolving to a private address is refused", async () => {
  const lookup = async () => [{ address: "169.254.169.254", family: 4 }];
  const result = await resolvePublicHost("evil.example.com", { lookup });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "private-address");
});

test("one private answer among several is enough to refuse", async () => {
  // A hostile resolver can answer with a public address for one query and a
  // private one for the next; refusing on any private answer closes that gap.
  const lookup = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.7", family: 4 },
  ];
  const result = await resolvePublicHost("mixed.example.com", { lookup });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "private-address");
});

test("a public hostname resolves through", async () => {
  const lookup = async () => [{ address: "142.250.72.14", family: 4 }];
  const result = await resolvePublicHost("calendar.google.com", { lookup });
  assert.equal(result.ok, true);
  assert.equal(result.addresses[0].address, "142.250.72.14");
});

test("a DNS failure is reported, not thrown", async () => {
  const lookup = async () => {
    throw new Error("ENOTFOUND");
  };
  const result = await resolvePublicHost("nope.example.com", { lookup });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "dns-failed");
});

test("a literal private address never reaches DNS", async () => {
  let called = false;
  const lookup = async () => {
    called = true;
    return [];
  };
  const result = await resolvePublicHost("10.0.0.1", { lookup });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "private-address");
  assert.equal(called, false, "a literal address must not trigger a lookup");
});

test("safeFetch refuses a private URL before any connection", async () => {
  let lookedUp = false;
  const result = await safeFetch("https://169.254.169.254/latest/meta-data", {
    lookup: async () => {
      lookedUp = true;
      return [];
    },
  });
  assert.equal(result.ok, false);
  assert.equal(lookedUp, false, "no DNS or connection for a blocked literal");
});

test("safeFetch refuses a name that resolves inward", async () => {
  const result = await safeFetch("https://metadata.example.com/x", {
    lookup: async () => [{ address: "169.254.169.254", family: 4 }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "private-address");
});

test("the pinned lookup answers both callback shapes Node uses", () => {
  const lookup = pinnedLookup("142.250.72.14", 4);

  // Single-address form.
  let single;
  lookup("calendar.google.com", {}, (err, address, family) => {
    single = { err, address, family };
  });
  assert.deepEqual(single, { err: null, address: "142.250.72.14", family: 4 });

  // { all: true } form: answering with a bare string here makes Node throw
  // ERR_INVALID_IP_ADDRESS, which silently broke every feed once.
  let many;
  lookup("calendar.google.com", { all: true }, (err, addresses) => {
    many = { err, addresses };
  });
  assert.deepEqual(many, { err: null, addresses: [{ address: "142.250.72.14", family: 4 }] });
});

test("redirects are re-validated instead of followed blindly", async () => {
  // The first hop is a public host that answers with a redirect pointing at the
  // cloud metadata address. Nothing may be contacted for the second hop.
  const contacted = [];
  const requestImpl = async ({ url }) => {
    contacted.push(url.hostname);
    return { status: 302, redirect: "http://169.254.169.254/latest/meta-data/" };
  };

  const result = await safeFetch("https://example.com/x", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    requestImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "https-required");
  assert.deepEqual(contacted, ["example.com"], "the redirect target must never be contacted");
});

test("a redirect to another public host is followed once", async () => {
  const contacted = [];
  const requestImpl = async ({ url }) => {
    contacted.push(url.hostname);
    if (url.hostname === "old.example.com") {
      return { status: 301, redirect: "https://new.example.com/cal.ics" };
    }
    return { status: 200, body: "BEGIN:VCALENDAR" };
  };

  const result = await safeFetch("https://old.example.com/cal.ics", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    requestImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.body, "BEGIN:VCALENDAR");
  assert.deepEqual(contacted, ["old.example.com", "new.example.com"]);
});

test("a redirect loop stops instead of spinning", async () => {
  let hops = 0;
  const result = await safeFetch("https://loop.example.com/x", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    requestImpl: async () => {
      hops += 1;
      return { status: 302, redirect: "https://loop.example.com/x" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "too-many-redirects");
  assert.ok(hops <= 5, `stopped after ${hops} hops`);
});
