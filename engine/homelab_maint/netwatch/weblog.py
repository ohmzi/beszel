"""A domain's access log, enriched for the Website pages (one page per domain in `DOMAINS`).

Two sources, merged into one newest-first table with a `host` on every row:

* **Origin logs** (`source: "log"`, one row per request). An app in `ORIGINS` (or `[netwatch] web_origins` in maint.toml, a
  hostname to container map) writes the nginx combined format to Docker's json-file driver; this module reads the recent tail with
  `docker logs`. The first address is the visitor when the app resolves it (home.ohmz.cloud does). Otherwise it is the Docker
  bridge, and the visitor is the last entry of the trailing forwarded field, the one Cloudflare appends.
* **Cloudflare edge rows** (`source: "cf"`, one row per hour, host and address). Net-watch stores these for every hostname on the
  zone, so a new ohmz.cloud subdomain shows up here with no change. A row carries a request count, the highest status of the
  hour and the path classes (`[netwatch.path_classes]`), never a raw path. For a host with an origin log, only the hours before
  the oldest line of that log come from here, so no request is counted twice.

Every row gets the DB-IP Lite city and network organization (`webgeo`). Three security tags come from the net-watch store:
`you` (the address, or its IPv6 /64, signed in to one of your apps in the last 30 days), `stranger` (an address that is not
you, on a sign-in host from `[netwatch.signin] hosts`) and `blocked` (Cloudflare block or challenge events against that address).

It is a **server-side** view. There is no client-side tracker, no cookie and no fingerprint: the page behind the hub login
shows what nginx and Cloudflare already recorded, and the User-Agent is the only device signal. A network organization is the
owner of the IP, not a person. Corporate NAT, a VPN, or an e-mail security scanner can be the thing that fetched the page.

Every host also gets the local port the Cloudflare tunnel sends it to (cloudflared's live ingress, served on its metrics address)
and the container or process listening there, so a row reads as "this visitor reached :8989 (sonarr)".
"""
from __future__ import annotations

import ipaddress
import json
import os
import re
import sqlite3
import time
import urllib.request
from datetime import datetime
from urllib.parse import urlsplit

from .. import core
from . import geofence, protect, webgeo

DOMAIN = "ohmz.cloud"
# Domain -> the published file its Website page reads.
DOMAINS = {"ohmz.cloud": "web.json", "ohmzhomelab.ca": "web-homelab.json"}
# cloudflared's metrics server; /config is its live ingress (hostname -> local service). `[netwatch] tunnel_config_url`.
TUNNEL_CONFIG_URL = "http://127.0.0.1:20241/config"
# Hostname -> container whose access log has the visitor address (in the first field or the trailing forwarded one).
ORIGINS = {
    "home.ohmz.cloud": "omar-iqbal",
    "aipublic.ohmz.cloud": "owui-public-gate",
    "insurance.ohmz.cloud": "carecost",
    "travstat-demo.ohmz.cloud": "travstats-demo-app",
}
CONTAINER = ORIGINS["home.ohmz.cloud"]
WINDOW_S = 7 * 86400
ROWS_MAX = 2000
SIZE_CAP = 900 * 1024
UA_MAX = 300
PATH_MAX = 300
REF_MAX = 300

_DOCKER_TS = re.compile(r"^\d{4}-\d{2}-\d{2}T\S+\s+")
_LINE = re.compile(
    r'^(?P<ip>\S+) \S+ \S+ \[(?P<time>[^\]]+)\] "(?P<method>\S+) (?P<path>\S+) (?P<proto>[^"]+)" '
    r'(?P<status>\d{3}) (?P<bytes>\d+) "(?P<referer>[^"]*)" "(?P<ua>[^"]*)"(?: "(?P<xff>[^"]*)")?'
)
_TIME = "%d/%b/%Y:%H:%M:%S %z"

NOTE = (
    "The network organization is the owner of the IP, not a person. A visit can be an e-mail security scanner, "
    "a VPN, or a shared cloud network rather than a person browsing. City is approximate. Device is parsed from the User-Agent. "
    "Cloudflare rows are hourly totals: the count, the highest status that hour and the kind of path, not the exact page."
)
ATTRIBUTION = "IP geolocation by DB-IP (https://db-ip.com)"


def in_domain(host: str, domain: str = DOMAIN) -> bool:
    h = (host or "").lower().rstrip(".")
    return h == domain or h.endswith("." + domain)


def _no_shell() -> bool:
    # The test harness sets this to keep tests off Docker, the host journal and the network. Production never sets it.
    return bool(os.environ.get("HOMELAB_MAINT_NO_SYSLOG"))


def tunnel_ports(url: str = TUNNEL_CONFIG_URL) -> tuple[dict[str, dict], str | None]:
    """Hostname -> {"service", "port"} from cloudflared's live ingress. Returns (map, error)."""
    if _no_shell():
        return {}, "tunnel reader disabled in tests"
    try:
        with urllib.request.urlopen(url, timeout=3) as resp:  # noqa: S310 - a fixed local address from config
            doc = json.load(resp)
    except (OSError, ValueError) as exc:
        return {}, f"tunnel config: {exc.__class__.__name__}"
    return parse_ingress(doc), None


def parse_ingress(doc: dict) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for rule in ((doc or {}).get("config") or doc or {}).get("ingress") or []:
        host, service = (rule.get("hostname") or "").lower().rstrip("."), rule.get("service") or ""
        if not host or host in out:
            continue
        port = None
        try:
            parts = urlsplit(service)
            if parts.hostname in ("localhost", "127.0.0.1", "::1"):
                port = parts.port or {"http": 80, "https": 443}.get(parts.scheme)
        except ValueError:
            pass
        out[host] = {"service": service[:120], "port": port}
    return out


_BIND = re.compile(r"(?:[\d.]+|\[[^\]]*\]|::):(\d+)->")


def _cgroup_container(pid: str) -> str:
    """The Docker container id a process runs in (a host-network container listens without docker-proxy), or ""."""
    try:
        text = open(f"/proc/{pid}/cgroup", encoding="ascii", errors="replace").read()
    except OSError:
        return ""
    m = re.search(r"docker[-/]([0-9a-f]{64})", text)
    return m.group(1) if m else ""


def port_owners() -> dict[int, str]:
    """Local TCP port -> the container publishing it or listening on it (host network), else the listening process name."""
    if _no_shell():
        return {}
    out: dict[int, str] = {}
    names: dict[str, str] = {}
    res = core.sh(["docker", "ps", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.Ports}}"], timeout=20)
    if res.returncode == 0:
        for line in (res.stdout or "").splitlines():
            cid, _, rest = line.partition("\t")
            name, _, ports = rest.partition("\t")
            names[cid] = name
            for m in _BIND.finditer(ports):
                out.setdefault(int(m.group(1)), name)
    res = core.sh(["ss", "-Hltnp"], timeout=10)
    if res.returncode == 0:
        for line in (res.stdout or "").splitlines():
            cols = line.split()
            if len(cols) < 6:
                continue
            port = cols[3].rsplit(":", 1)[-1]
            proc = re.search(r'\(\("([^"]+)",pid=(\d+)', " ".join(cols[5:]))
            if not (port.isdigit() and proc) or proc.group(1) == "docker-proxy":
                continue
            out.setdefault(int(port), names.get(_cgroup_container(proc.group(2)), "") or proc.group(1))
    return out


def parse_line(line: str) -> dict | None:
    """One nginx combined line (with or without Docker's timestamp prefix), or None."""
    line = _DOCKER_TS.sub("", line.strip(), count=1)
    match = _LINE.match(line)
    if not match:
        return None
    try:
        ts = datetime.strptime(match.group("time"), _TIME).timestamp()
        status = int(match.group("status"))
        size = int(match.group("bytes"))
    except ValueError:
        return None
    referer = match.group("referer")
    xff = match.group("xff") or ""
    return {
        "ts": ts,
        "ip": match.group("ip"),
        "method": match.group("method"),
        "path": match.group("path"),
        "proto": match.group("proto"),
        "status": status,
        "bytes": size,
        "referer": "" if referer == "-" else referer,
        "ua": match.group("ua"),
        "xff": "" if xff == "-" else xff,
    }


def _is_public(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return not (addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_multicast
                or addr.is_unspecified or addr.is_reserved)


def client_ip(row: dict) -> str:
    """The visitor address: the first field when it is public, else the last forwarded entry (the one Cloudflare appended,
    so a client cannot choose it), else "" (a LAN or bridge request with nothing forwarded)."""
    if _is_public(row["ip"]):
        return row["ip"]
    entries = [e.strip() for e in (row.get("xff") or "").split(",") if e.strip()]
    if entries and _is_public(entries[-1]):
        return entries[-1]
    return ""


def _is_probe(ua: str) -> bool:
    low = (ua or "").lower()
    return low.startswith("homelab-maint") or "homelab-maint-probe" in low


def parse_ua(ua: str) -> tuple[str, str, str]:
    """(device, browser, os) from a User-Agent. Deliberately coarse; no fingerprinting."""
    low = (ua or "").lower()
    if not low:
        return "", "", ""
    if any(token in low for token in ("bot", "crawler", "spider", "preview", "scanner", "headless")):
        return "Bot", "Bot", "Bot"
    if "iphone" in low:
        device, os_ = "iPhone", "iOS"
    elif "ipad" in low:
        device, os_ = "iPad", "iOS"
    elif "android" in low:
        device, os_ = "Android", "Android"
    elif "windows" in low:
        device, os_ = "Desktop", "Windows"
    elif "mac os x" in low or "macintosh" in low:
        device, os_ = "Desktop", "macOS"
    elif "linux" in low:
        device, os_ = "Desktop", "Linux"
    else:
        device, os_ = "Other", "Other"
    if "edg" in low:
        browser = "Edge"
    elif "chrome" in low or "crios" in low:
        browser = "Chrome"
    elif "firefox" in low or "fxios" in low:
        browser = "Firefox"
    elif "safari" in low:
        browser = "Safari"
    else:
        browser = "Other"
    return device, browser, os_


def read_logs(container: str = CONTAINER) -> tuple[list[str], str | None]:
    """The recent Docker log tail for one origin. Returns (lines, error)."""
    if _no_shell():
        return [], "log reader disabled in tests"
    result = core.sh(["docker", "logs", "--timestamps", "--tail", "5000", container], timeout=30)
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()
        return [], detail[-1] if detail else f"docker logs exited {result.returncode}"
    return (result.stdout or "").splitlines(), None


def _log_rows(host: str, lines: list[str], lo: float) -> tuple[list[dict], float | None]:
    """The visitor rows since `lo`, and the time of the oldest line read (probes included): from then on the log is complete."""
    rows, seen, oldest = [], set(), None
    for line in lines:
        row = parse_line(line)
        if not row:
            continue
        oldest = row["ts"] if oldest is None else min(oldest, row["ts"])
        if row["ts"] < lo or _is_probe(row["ua"]):
            continue
        ip = client_ip(row)
        if not ip:
            continue
        key = (row["ts"], ip, row["path"], row["ua"])
        if key in seen:
            continue
        seen.add(key)
        device, browser, os_ = parse_ua(row["ua"])
        rows.append({"ts": row["ts"], "host": host, "source": "log", "count": 1, "ip": ip, "path": row["path"],
                     "referer": row["referer"], "status": row["status"], "bytes": row["bytes"],
                     "device": device, "browser": browser, "os": os_})
    return rows, oldest


def _edge_rows(db, lo: float, covered: dict[str, float], domain: str = DOMAIN) -> list[dict]:
    """Cloudflare edge rows for the domain since `lo`, one per (hour, host, address). A host in `covered` keeps only the hours
    that end before its origin log starts: the log has the rest, request by request."""
    cur = db.execute(
        "SELECT bucket, lower(host), client_ip, max(country), max(asn), max(status), group_concat(DISTINCT path_class), "
        "sum(count), sum(bytes) FROM edge WHERE bucket >= ? AND (lower(host) = ? OR lower(host) LIKE ?) "
        "GROUP BY bucket, lower(host), client_ip",
        (int(lo // 3600) * 3600, domain, "%." + domain),
    )
    rows = []
    for bucket, host, ip, country, asn, status, classes, count, size in cur:
        if not _is_public(ip) or (host in covered and bucket + 3600 > covered[host]):
            continue
        rows.append({"ts": float(bucket), "host": host, "source": "cf", "count": int(count or 0), "ip": ip,
                     "cf_country": country or "", "cf_asn": int(asn or 0),
                     "path": ",".join(sorted(set((classes or "").split(",")) - {""})),
                     "referer": "", "status": int(status or 0), "bytes": int(size or 0),
                     "device": "", "browser": "", "os": ""})
    return rows


def _geofence(db, now: float, domain: str = DOMAIN) -> dict:
    """The country block as this domain sees it: its zone's rule, the trusted list, and the last day's requests from a country
    the host does not allow that Cloudflare answered 403."""
    st = geofence.state(db)
    if not st:
        return {"status": "off"}
    allowed = {str(c) for c in st.get("countries") or []}
    wide = st.get("wide") or {}
    wide_hosts = {h for h in wide.get("hosts") or [] if h == domain or h.endswith("." + domain)}
    extra = {str(c) for c in wide.get("countries") or []}
    cur = db.execute(
        "SELECT lower(host), country, sum(count) FROM edge WHERE bucket >= ? AND status = 403 "
        "AND (lower(host) = ? OR lower(host) LIKE ?) GROUP BY lower(host), country",
        (int((now - 86400) // 3600) * 3600, domain, "%." + domain))
    counts: dict[str, int] = {}
    for host, country, n in cur:
        ok = allowed | (extra if host.split(":")[0] in wide_hosts else set())
        if (country or "") not in ok:
            counts[country or "??"] = counts.get(country or "??", 0) + int(n or 0)
    by_country = sorted(([c, n] for c, n in counts.items()), key=lambda r: (-r[1], r[0]))
    rule = (st.get("rules") or {}).get(domain, "unknown")
    problems = list(st.get("problems") or [])
    return {
        "status": "ok" if rule == "ok" and not problems else "problem",
        "rule": rule,
        "countries": sorted(allowed),
        "wide": {"hosts": sorted(wide_hosts), "countries": sorted(extra)} if wide_hosts else None,
        "trusted": st.get("trusted") or {},
        "host": st.get("host") or None,
        "problems": problems,
        "checked": st.get("checked"),
        "blocked_24h": {"requests": sum(n for _, n in by_country), "countries": by_country[:8]},
    }


# Cloudflare security actions that stop or challenge a request. Others (link_maze_injected, log, skip, allow) let it through.
BLOCK_ACTIONS = ("block", "managed_challenge", "challenge", "js_challenge", "jschallenge")


def _blocked(db, lo: float, domain: str = DOMAIN) -> dict[str, int]:
    """Cloudflare block and challenge events per address on the domain since `lo` (detail is "<action>/<source>")."""
    cur = db.execute(
        "SELECT src, detail FROM events WHERE kind = 'cf_security' AND ts >= ? AND (lower(dst) = ? OR lower(dst) LIKE ?)",
        (lo, domain, "%." + domain))
    out: dict[str, int] = {}
    for src, detail in cur:
        if (detail or "").split("/", 1)[0] in BLOCK_ACTIONS:
            out[src] = out.get(src, 0) + 1
    return out


def _mine(db, now: float):
    """A predicate: True for an address that signed in within protect.SIGNIN_S, or shares its IPv6 /64 (a home prefix
    hands out fresh addresses; the /64 stays the same)."""
    exact, nets = set(), set()
    for (ip,) in db.execute("SELECT DISTINCT ip FROM signins WHERE last_seen >= ?", (now - protect.SIGNIN_S,)):
        try:
            addr = protect._norm(ip)
        except ValueError:
            continue
        exact.add(addr)
        if addr.version == 6:
            nets.add(ipaddress.ip_network(f"{addr}/64", strict=False))

    def mine(ip: str) -> bool:
        try:
            addr = protect._norm(ip)
        except ValueError:
            return False
        return addr in exact or (addr.version == 6 and any(addr in n for n in nets))

    return mine


def _open_store():
    path = core.STATE_DIR / "netwatch.db"
    if not path.exists():
        return None, "missing"
    try:                                     # read-only: the collector keeps writing
        return sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True), None
    except (OSError, sqlite3.Error) as exc:
        return None, f"store: {exc.__class__.__name__}"


def _size(doc: dict) -> int:
    return len(json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "replace"))


def build_web(now: float | None = None, logs: dict[str, list[str]] | None = None, geo=None, db=None,
              cfg: dict | None = None, domain: str = DOMAIN, tunnel: dict[str, dict] | None = None,
              owners: dict[int, str] | None = None) -> dict:
    """One domain's Website document (web.json for ohmz.cloud). `logs` (hostname -> lines), `geo`, `db`, `cfg` (the [netwatch]
    table), `tunnel` (hostname -> {service, port}) and `owners` (port -> container) are injectable for tests."""
    from ..publish import clean  # local: publish imports this module only from a builder

    now = time.time() if now is None else float(now)
    lo = now - WINDOW_S
    if cfg is None:
        try:
            cfg = core.load_config().get("netwatch") or {}
        except Exception:  # noqa: BLE001
            cfg = {}
    origins = {h.lower(): c for h, c in (cfg.get("web_origins") or ORIGINS).items() if in_domain(h, domain)}
    private = sorted({h.lower() for h in ((cfg.get("signin") or {}).get("hosts") or []) if in_domain(h, domain)})
    tunnel_error = None
    if tunnel is None:
        tunnel, tunnel_error = tunnel_ports(cfg.get("tunnel_config_url") or TUNNEL_CONFIG_URL)
    tunnel = {h: v for h, v in tunnel.items() if in_domain(h, domain)}
    if owners is None:
        owners = port_owners()

    # Origin logs.
    rows: list[dict] = []
    log_sources: dict[str, dict] = {}
    covered: dict[str, float] = {}
    for host, container in sorted(origins.items()):
        if logs is not None:
            lines, error = logs.get(host, []), (None if host in logs else "not given")
        else:
            lines, error = read_logs(container)
        got, oldest = _log_rows(host, lines, lo)
        rows += got
        if error is None and oldest is not None:
            covered[host] = oldest
        log_sources[host] = {"container": container, "status": "ok" if got else ("error" if error else "empty"),
                             "error": error}

    # Cloudflare edge rows and the security tags.
    own_db = db is None
    cf_error = None
    if own_db:
        db, cf_error = _open_store()
    blocked: dict[str, int] = {}
    fence: dict = {"status": "off"}
    mine = lambda ip: False  # noqa: E731
    cf_rows: list[dict] = []
    if db is not None:
        try:
            cf_rows = _edge_rows(db, lo, covered, domain)
            blocked = _blocked(db, lo, domain)
            mine = _mine(db, now)
            fence = _geofence(db, now, domain)
        except sqlite3.Error as exc:
            cf_error = f"store: {exc.__class__.__name__}"
        finally:
            if own_db:
                db.close()
    rows += cf_rows

    for row in rows:
        row["you"] = mine(row["ip"])
        row["stranger"] = row["host"] in private and not row["you"]
        row["blocked"] = blocked.get(row["ip"], 0)
    rows.sort(key=lambda r: (r["ts"], r["host"], r["ip"]), reverse=True)

    # Per-site totals over the whole window, before the row cap.
    sites: dict[str, dict] = {}
    for row in rows:
        s = sites.setdefault(row["host"], {"host": row["host"], "private": row["host"] in private,
                                           "source": "log" if row["host"] in covered else "cf", "requests": 0,
                                           "you": 0, "last": row["ts"], "_ips": set(), "_strangers": set(),
                                           "_blocked": set()})
        s["requests"] += row["count"]
        if row["you"]:
            s["you"] += row["count"]
        else:
            s["_ips"].add(row["ip"])
        if row["stranger"]:
            s["_strangers"].add(row["ip"])
        if row["blocked"]:
            s["_blocked"].add(row["ip"])
    for host in tunnel:                      # a tunnel host nobody reached this week still has a port to show
        sites.setdefault(host, {"host": host, "private": host in private, "source": "cf", "requests": 0, "you": 0,
                                "last": None, "_ips": set(), "_strangers": set(), "_blocked": set()})

    def port_of(host: str) -> tuple[int | None, str]:
        port = (tunnel.get(host) or {}).get("port")
        return port, (owners.get(port, "") if port else "")

    site_list = []
    for s in sorted(sites.values(), key=lambda s: (-s["requests"], s["host"])):
        port, app = port_of(s["host"])
        site_list.append({"host": s["host"], "private": s["private"], "source": s["source"], "requests": s["requests"],
                          "you": s["you"], "visitors": len(s["_ips"]), "strangers": len(s["_strangers"]),
                          "blocked": len(s["_blocked"]), "last": int(s["last"]) if s["last"] is not None else None,
                          "tunnel": s["host"] in tunnel, "port": port, "app": clean(app, 80),
                          "service": clean((tunnel.get(s["host"]) or {}).get("service", ""), 120)})
    total = len(rows)
    rows = rows[:ROWS_MAX]

    own_geo = geo is None
    if own_geo:
        geo = webgeo.GeoLookup()
    geo_ok = getattr(geo, "conn", None) is not None

    cache: dict[str, dict] = {}
    out = []
    for row in rows:
        ip = row["ip"]
        if ip not in cache:
            cache[ip] = (geo.lookup(ip) if geo is not None else {}) or {}
        geo_row = cache[ip]
        out.append({
            "ts": int(row["ts"]),
            "host": clean(row["host"], 120),
            "port": port_of(row["host"])[0],
            "source": row["source"],
            "count": row["count"],
            "ip": clean(ip, 64),
            "country": clean(geo_row.get("country") or row.get("cf_country", ""), 8),
            "region": clean(geo_row.get("region", ""), 80),
            "city": clean(geo_row.get("city", ""), 80),
            "asn": int(geo_row.get("asn") or row.get("cf_asn") or 0),
            "org": clean(geo_row.get("org", ""), 120),
            "device": row["device"],
            "browser": row["browser"],
            "os": row["os"],
            "path": clean(row["path"], PATH_MAX),
            "referer": clean(row["referer"], REF_MAX),
            "status": row["status"],
            "bytes": row["bytes"],
            "you": row["you"],
            "stranger": row["stranger"],
            "blocked": row["blocked"],
        })
    if own_geo:
        geo.close()

    cf_status = "ok" if cf_rows else ("error" if cf_error and cf_error != "missing" else (cf_error or "empty"))
    doc = {
        "generated": now,
        "available": bool(out),
        "domain": domain,
        "rows": out,
        "total": total,
        "sites": site_list,
        "private": private,
        "window": {"from": out[-1]["ts"] if out else None, "to": out[0]["ts"] if out else None, "days": WINDOW_S // 86400},
        "sources": {
            "logs": log_sources,
            "cloudflare": {"status": cf_status, "error": None if cf_status in ("ok", "empty") else cf_error},
            "geo": {"status": "ok" if geo_ok else "missing"},
            "tunnel": {"status": "ok" if tunnel else ("error" if tunnel_error else "empty"), "error": tunnel_error,
                       "hosts": len(tunnel)},
        },
        "geofence": fence,
        "note": NOTE,
        "attribution": ATTRIBUTION,
    }
    while _size(doc) > SIZE_CAP and doc["rows"]:
        del doc["rows"][-max(1, len(doc["rows"]) // 4):]
    if doc["rows"]:
        doc["window"]["from"] = doc["rows"][-1]["ts"]
    return doc
