"""netwatch.geofence: keeps the Cloudflare country block from locking out the owner and family.

Each zone carries one hand-made WAF custom rule whose description starts with RULE_TAG, of the form

    (not ip.src in $homelab_trusted and ((http.host eq "photos.example.com" and not ip.src.country in {"US" "CA" "JP" "AU" "NZ"})
     or (http.host ne "photos.example.com" and not ip.src.country in {"US" "CA"})))

`countries` pass on every host; `wide_hosts` (the apps family uses) also pass `wide_countries`.

The rule is the owner's (its description starts "manual:"), so this module never writes it. It keeps the account IP list the
rule names equal to three kinds of address, and checks the rule is still there:

  signin   every address that signed in within protect.SIGNIN_S: a sign-in app at the edge, sshd, or a Plex session. Plex and
           sshd do not pass through Cloudflare, so someone abroad who opens Plex is let onto the websites within minutes.
           IPv6 is widened to its /64, as weblog._mine does (a home prefix hands out fresh addresses; the /64 stays).
  second   an address Cloudflare places outside every allowed country while the local DB-IP data places it inside one,
           on a network (DB-IP organization) that one of the signed-in addresses also uses, and that is not a cloud, hosting
           or CDN company. Two geo databases disagree about a home or mobile line your people use, so it gets the benefit of
           the doubt until SECOND_OPINION_S after it was last seen. Mobile carriers are where this bites. Scanners do not
           pass: they sit on cloud networks (DB-IP shows Palo Alto's as "Google LLC"), and Tor (Cloudflare T1) never does.
  allow    the configured `allow` entries: a family member's fixed address, or a range to let through while travelling.

A zone without the rule, a rule that is off or no longer names the list, a list net-watch cannot find or write, or rules it
cannot read make the source stale, and the net_watch task already reports stale sources by email.

Ports that never pass through Cloudflare (Plex on 32400, Immich on 2283, both forwarded by the router) get the same idea on
this host: nft table `inet geofence` drops a NEW connection to `host_ports` unless its source is in `host_countries` (DB-IP
ranges, merged), on the trusted list above, or private (LAN, Tailscale, Docker, loopback). It hooks prerouting before
Docker's DNAT, so it sees the published port. It fails open: without geo data, or with no host_ports, the table is removed
rather than left dropping everything. The table is rebuilt when its contents change or it has gone (a reboot, a flush).

Config, [netwatch.geofence]: list (default homelab_trusted), countries (default US CA), wide_hosts and wide_countries (default
none), allow (default []), host_ports (default none) and host_countries (default: countries plus wide_countries). It lives in rules.d (rule netwatch.settings), which compiles maint.toml. Without it the source skips.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json

from homelab_maint.netwatch import protect, store, webgeo
from homelab_maint.netwatch.cloudflare import CFUnavailable

RULE_TAG = "manual: geofence"
LIST_DEFAULT = "homelab_trusted"
COUNTRIES_DEFAULT = ("US", "CA")
SECOND_OPINION_S = 7 * 86400
LIST_MAX = 10_000            # the free plan's item cap for an account list
NO_SECOND_OPINION = {"T1"}   # Tor exits: Cloudflare knows, DB-IP shows the exit's hosting country
# A DB-IP organization containing one of these is a cloud, hosting, CDN or big-platform network: never a second opinion,
# even when a signed-in address shares it (a VPN exit, a link-preview fetcher).
HOSTING_WORDS = (
    "google", "amazon", "aws", "microsoft", "azure", "cloudflare", "akamai", "fastly", "digitalocean", "linode", "ovh",
    "hetzner", "oracle", "alibaba", "tencent", "huawei", "facebook", "meta platforms", "apple", "vultr", "choopa",
    "leaseweb", "m247", "datacamp", "contabo", "scaleway", "ionos", "kamatera", "netcup", "g-core", "gcore", "palo alto",
    "hosting", "server", "cloud", "data center", "datacenter", "vps", "colo", "usenet", "eweka", "vpn", "proxy",
)
STATE_KEY = "geofence:state"
DIGEST_KEY = "geofence:digest"
HOST_DIGEST_KEY = "geofence:host_digest"
NFT_TABLE = "geofence"
PRIVATE_NETS = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
                "fc00::/7", "fe80::/10", "::1/128")
_RANGES: dict = {}           # (geo path, mtime, countries) -> {4: [(lo, hi)], 6: [...]}; DB-IP changes monthly


def _entry(ip: str) -> str | None:
    """The list item for one address: the IPv4 address itself, or the IPv6 /64 around it. None for anything that is not a
    global internet address (LAN, Tailscale, loopback never reach Cloudflare as a client)."""
    try:
        addr = protect._norm(ip)
    except ValueError:
        return None
    if not protect._internet(addr):
        return None
    if addr.version == 6:
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return str(addr)


def countries(cfg: dict) -> set[str]:
    """The countries that pass on every host."""
    return {str(c).upper() for c in (cfg.get("countries") or COUNTRIES_DEFAULT)}


def wide(cfg: dict) -> tuple[set[str], set[str]]:
    """(hosts, extra countries): the hosts family uses also let in these countries."""
    return ({str(h).lower() for h in cfg.get("wide_hosts") or []},
            {str(c).upper() for c in cfg.get("wide_countries") or []})


def every_allowed(cfg: dict) -> set[str]:
    """Every country that passes somewhere: the second opinion's test."""
    return countries(cfg) | wide(cfg)[1]


def signin_entries(db, now: float, geo=None) -> dict[str, str]:
    """Plex and sshd sign-ins always count. An edge sign-in (a 2xx on a sign-in app's API) from a cloud or hosting network does
    not: that is a link-preview fetcher or a server, and a VPN exit is better listed under `allow` on purpose."""
    out: dict[str, str] = {}
    rows = db.execute("SELECT ip, group_concat(DISTINCT source) FROM signins WHERE last_seen >= ? GROUP BY ip",
                      (now - protect.SIGNIN_S,))
    checks = geo is not None and getattr(geo, "conn", None) is not None
    for ip, sources in rows:
        entry = _entry(ip)
        if not entry or entry in out:
            continue
        kinds = sorted({s.split(":", 1)[0] for s in (sources or "").split(",") if s})
        if kinds == ["edge"] and checks and _hosting(geo.lookup(ip).get("org") or ""):
            continue
        out[entry] = "signed in (" + ", ".join(kinds) + ")"
    return out


def _hosting(org: str) -> bool:
    low = (org or "").lower()
    return any(word in low for word in HOSTING_WORDS)


def family_networks(db, now: float, geo) -> set[str]:
    """DB-IP organizations of the addresses that signed in within protect.SIGNIN_S, minus cloud and hosting networks."""
    orgs = set()
    for (ip,) in db.execute("SELECT DISTINCT ip FROM signins WHERE last_seen >= ?", (now - protect.SIGNIN_S,)):
        if _entry(ip):
            org = geo.lookup(ip).get("org") or ""
            if org and not _hosting(org):
                orgs.add(org)
    return orgs


def second_opinion_entries(db, now: float, allowed: set[str], geo) -> dict[str, str]:
    """Addresses Cloudflare put outside `allowed` within SECOND_OPINION_S that DB-IP puts inside it, on a family network (see
    the module docstring). Read from the edge table, which holds Cloudflare's country for every request, blocked ones
    included, so an address that got through on this entry keeps it while it is still in use."""
    if geo is None or getattr(geo, "conn", None) is None:
        return {}
    families = family_networks(db, now, geo)
    if not families:
        return {}
    out: dict[str, str] = {}
    marks = ",".join("?" * len(allowed)) or "''"
    rows = db.execute(
        f"SELECT client_ip, country FROM edge WHERE bucket >= ? AND country NOT IN ({marks}) GROUP BY client_ip, country",
        (now - SECOND_OPINION_S, *sorted(allowed)),
    )
    for ip, cf_country in rows:
        if (cf_country or "").upper() in NO_SECOND_OPINION:
            continue
        found = geo.lookup(ip)
        local = (found.get("country") or "").upper()
        if local not in allowed or (found.get("org") or "") not in families:
            continue
        entry = _entry(ip)
        if entry and entry not in out:
            out[entry] = f"second opinion: Cloudflare says {cf_country or '??'}, DB-IP says {local}"
    return out


def allow_entries(cfg: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    for raw in cfg.get("allow") or []:
        try:
            net = ipaddress.ip_network(str(raw).strip(), strict=False)
        except ValueError:
            continue
        one = net.num_addresses == 1             # a single address is listed bare, as sign-ins are
        out[str(net.network_address) if one else str(net)] = "allowed in config"
    return out


def wanted(db, now: float, cfg: dict, geo=None) -> tuple[list[tuple[str, str]], dict[str, int]]:
    """The list's items in priority order (config, then sign-ins, then second opinions), capped at LIST_MAX, and a count per
    kind. A network already covered by an earlier item is not repeated."""
    groups = (("allow", allow_entries(cfg)), ("signin", signin_entries(db, now, geo)),
              ("second", second_opinion_entries(db, now, every_allowed(cfg), geo)))
    items: list[tuple[str, str]] = []
    nets: list = []
    counts: dict[str, int] = {}
    for kind, entries in groups:
        counts[kind] = 0
        for entry in sorted(entries):
            net = ipaddress.ip_network(entry, strict=False)
            if len(items) >= LIST_MAX or any(net.version == n.version and net.subnet_of(n) for n in nets):
                continue
            nets.append(net)
            items.append((entry, entries[entry]))
            counts[kind] += 1
    return items, counts


def check_rules(cf, zones: dict[str, str], list_name: str) -> dict[str, str]:
    """Zone name to ok | missing | disabled | no-list | unreadable:<reason>."""
    out: dict[str, str] = {}
    for name, zone_id in sorted(zones.items()):
        try:
            rules = cf.custom_rules(zone_id)
        except CFUnavailable as exc:
            out[name] = f"unreadable:{exc.reason}"
            continue
        rule = next((r for r in rules if str(r.get("description") or "").startswith(RULE_TAG)), None)
        if rule is None:
            out[name] = "missing"
        elif not rule.get("enabled", True):
            out[name] = "disabled"
        elif f"${list_name}" not in str(rule.get("expression") or ""):
            out[name] = "no-list"
        else:
            out[name] = "ok"
    return out


def _merge(ranges: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[list[int]] = []
    for lo, hi in sorted(ranges):
        if out and lo <= out[-1][1] + 1:
            out[-1][1] = max(out[-1][1], hi)
        else:
            out.append([lo, hi])
    return [(lo, hi) for lo, hi in out]


def country_ranges(path, wanted_countries: set[str]) -> dict[int, list[tuple[int, int]]]:
    """Merged DB-IP ranges of the countries, per address family. Empty when the data is missing. Cached per file version."""
    import os
    import sqlite3
    try:
        mtime = os.stat(path).st_mtime
    except OSError:
        return {4: [], 6: []}
    key = (str(path), mtime, tuple(sorted(wanted_countries)))
    if key not in _RANGES:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            marks = ",".join("?" * len(wanted_countries)) or "''"
            got = {}
            for family in (4, 6):
                rows = conn.execute(f"SELECT start_hex, end_hex FROM city WHERE family = ? AND country IN ({marks})",
                                    (family, *sorted(wanted_countries)))
                got[family] = _merge([(int(a, 16), int(b, 16)) for a, b in rows])
        finally:
            conn.close()
        _RANGES.clear()
        _RANGES[key] = got
    return _RANGES[key]


def host_script(ports: list[int], ranges: dict[int, list[tuple[int, int]]], entries: list[str]) -> str:
    """The nft file that replaces table inet geofence in one transaction: the allowed sources per family (country ranges,
    trusted entries, private networks, merged) and the drop rules for NEW connections to `ports` from anywhere else."""
    extra: dict[int, list[tuple[int, int]]] = {4: [], 6: []}
    for raw in list(entries) + list(PRIVATE_NETS):
        net = ipaddress.ip_network(raw, strict=False)
        extra[net.version].append((int(net.network_address), int(net.broadcast_address)))
    lines = [f"table inet {NFT_TABLE} {{}}", f"delete table inet {NFT_TABLE}", f"table inet {NFT_TABLE} {{"]
    for family, kind, cls in ((4, "ipv4_addr", ipaddress.IPv4Address), (6, "ipv6_addr", ipaddress.IPv6Address)):
        merged = _merge(list(ranges.get(family) or []) + extra[family])
        els = ", ".join(str(cls(lo)) if lo == hi else f"{cls(lo)}-{cls(hi)}" for lo, hi in merged)
        lines.append(f"  set allow{family} {{ type {kind}; flags interval; elements = {{ {els} }} }}")
    dports = ", ".join(str(int(p)) for p in sorted(set(ports)))
    lines += [
        "  chain pre {",
        "    type filter hook prerouting priority -110; policy accept;",
        f"    tcp dport {{ {dports} }} ct state new ip saddr != @allow4 counter drop",
        f"    tcp dport {{ {dports} }} ct state new ip6 saddr != @allow6 counter drop",
        "  }",
        "}",
    ]
    return "\n".join(lines) + "\n"


def _table_present(sh) -> bool:
    return sh(["nft", "list", "chain", "inet", NFT_TABLE, "pre"], timeout=20).returncode == 0


def host_drops(sh) -> int | None:
    """Packets dropped since the table was last loaded, or None when it is not there."""
    cp = sh(["nft", "list", "chain", "inet", NFT_TABLE, "pre"], timeout=20)
    if cp.returncode != 0:
        return None
    import re
    return sum(int(n) for n in re.findall(r"counter packets (\d+)", cp.stdout or ""))


def sync_host(db, cfg: dict, entries: list[str], sh, geo_path=None) -> tuple[dict, list[str]]:
    """Keep table inet geofence in step. Returns (state for the page, problems)."""
    ports = [int(p) for p in cfg.get("host_ports") or []]
    allowed = {str(c).upper() for c in cfg.get("host_countries") or []} or every_allowed(cfg)
    st: dict = {"ports": sorted(set(ports)), "countries": sorted(allowed)}
    if not ports:
        if _table_present(sh):
            sh(["nft", "delete", "table", "inet", NFT_TABLE], timeout=20)
        store.meta_set(db, HOST_DIGEST_KEY, "")
        st["status"] = "off"
        return st, []
    ranges = country_ranges(geo_path or webgeo.db_path(), allowed)
    if not ranges.get(4) or not ranges.get(6):        # fail open: never drop on missing data
        if _table_present(sh):
            sh(["nft", "delete", "table", "inet", NFT_TABLE], timeout=20)
        store.meta_set(db, HOST_DIGEST_KEY, "")
        st["status"] = "no-geo"
        return st, ["host-no-geo"]
    script = host_script(ports, ranges, entries)
    digest = hashlib.sha256(script.encode()).hexdigest()
    if digest != store.meta_get(db, HOST_DIGEST_KEY) or not _table_present(sh):
        cp = sh(["nft", "-f", "-"], timeout=60, input_=script)
        if cp.returncode != 0:
            st["status"] = "error"
            return st, ["host-nft"]
        store.meta_set(db, HOST_DIGEST_KEY, digest)
    st["status"] = "ok"
    st["ranges"] = {"v4": len(ranges[4]), "v6": len(ranges[6])}
    st["drops"] = host_drops(sh)
    return st, []


def sync(db, now: float, cf, cfg: dict | None, geo=None, sh=None) -> str:
    """One pass: check the rules, rebuild the list when its items changed, keep the host table. Returns the source status."""
    if cfg is None:
        return "skipped"
    if cf is None and not cfg.get("host_ports"):
        return "skipped"
    list_name = str(cfg.get("list") or LIST_DEFAULT)
    problems: list[str] = []
    hosts, extra = wide(cfg)
    state: dict = {"list": list_name, "countries": sorted(countries(cfg)), "checked": int(now),
                   "wide": {"hosts": sorted(hosts), "countries": sorted(extra - countries(cfg))}}

    if cf is not None:
        try:
            zones = cf.zones()
            state["rules"] = check_rules(cf, zones, list_name)
            problems += [f"{v.split(':')[0]}:{z}" for z, v in state["rules"].items() if v != "ok"]
        except CFUnavailable as exc:
            state["rules"] = {}
            problems.append(f"zones-{exc.reason}")

    own_geo = geo is None
    if own_geo:
        geo = webgeo.GeoLookup()
    state["second_opinion"] = geo is not None and getattr(geo, "conn", None) is not None
    try:
        items, counts = wanted(db, now, cfg, geo)
    finally:
        if own_geo:
            geo.close()
    state["trusted"] = counts

    digest = hashlib.sha256(json.dumps(items).encode()).hexdigest()
    previous = json.loads(store.meta_get(db, STATE_KEY) or "{}")
    state["synced"] = previous.get("synced")
    if cf is not None and digest != store.meta_get(db, DIGEST_KEY):
        try:
            list_id = cf.find_list(list_name)
            if list_id is None:
                problems.append("list-missing")
            else:
                cf.replace_list_items(list_id, items)
                store.meta_set(db, DIGEST_KEY, digest)
                state["synced"] = int(now)
        except CFUnavailable as exc:
            problems.append(f"list-{exc.reason}")
    if sh is not None:
        try:
            state["host"], host_problems = sync_host(db, cfg, [i for i, _ in items], sh)
        except Exception as exc:  # noqa: BLE001  (a host failure must not hide the Cloudflare half)
            state["host"], host_problems = {"status": "error"}, [f"host-{type(exc).__name__}"]
        problems += host_problems
    state["problems"] = problems
    store.meta_set(db, STATE_KEY, json.dumps(state, sort_keys=True))
    return "ok" if not problems else "stale:" + ",".join(problems)[:120]


def state(db) -> dict:
    """The last pass's summary, for the publisher. Empty when the source never ran."""
    try:
        return json.loads(store.meta_get(db, STATE_KEY) or "{}")
    except ValueError:
        return {}
