"""Tests for homelab_maint/netwatch/geofence.py: which addresses the country block trusts, the rule check, and when the list is
rewritten. A fake Cloudflare client and a fake geo lookup; a real temporary store."""
import conftest  # noqa: F401  (points HOMELAB_MAINT_* at tmp dirs before homelab_maint.core is imported)

import json

import pytest

from homelab_maint.netwatch import geofence, store
from homelab_maint.netwatch.cloudflare import CFUnavailable
from homelab_maint.netwatch.model import EdgeRow

NOW = 1_800_000_000.0
DAY = 86400
RULE = {"description": "manual: geofence allow US CA JP AU NZ", "enabled": True,
        "expression": '(not ip.src.country in {"US" "CA" "JP" "AU" "NZ"}) and not ip.src in $homelab_trusted'}
CFG = {"list": "homelab_trusted", "countries": ["US", "CA"], "wide_hosts": ["photos.test"],
       "wide_countries": ["JP", "AU", "NZ"], "allow": []}


class FakeGeo:
    conn = object()

    def __init__(self, table):
        self.table = table

    def lookup(self, ip):
        got = self.table.get(ip, "")
        country, _, org = got.partition("|")
        return {"country": country, "org": org or "Home ISP"}

    def close(self):
        pass


class FakeCF:
    def __init__(self, rules=None, list_id="L1", fail=None):
        self.rules = rules if rules is not None else {"z1": [RULE], "z2": [RULE]}
        self.list_id = list_id
        self.fail = fail
        self.writes: list[list] = []

    def zones(self):
        return {"one.test": "z1", "two.test": "z2"}

    def custom_rules(self, zone_id):
        if self.fail == "rules":
            raise CFUnavailable("http-403")
        return self.rules.get(zone_id, [])

    def find_list(self, name):
        return self.list_id if name == "homelab_trusted" else None

    def replace_list_items(self, list_id, items):
        if self.fail == "write":
            raise CFUnavailable("http-403")
        self.writes.append(list(items))


@pytest.fixture
def db(tmp_path):
    conn = store.open_db(tmp_path / "n.db")
    yield conn
    conn.close()


def _signin(db, ip, source="edge:photos.test", age=0):
    with db:
        db.execute("INSERT INTO signins (ip, source, last_seen) VALUES (?, ?, ?)", (ip, source, NOW - age))


def _edge(db, ip, country, age=0, status=403):
    store.upsert_edge(db, [EdgeRow(bucket=int(NOW - age), zone="z1", host="photos.test", client_ip=ip, country=country,
                                   asn=0, status=status, path_class="", count=1, bytes=0)])


def test_recent_signins_are_trusted_ipv6_as_its_64_and_old_or_private_ones_are_not(db):
    _signin(db, "45.12.3.7")
    _signin(db, "2a02:1:2:3:aaaa::1", source="plex")
    _signin(db, "45.12.4.9", age=31 * DAY)
    _signin(db, "192.168.40.5", source="sshd")
    got = geofence.signin_entries(db, NOW)
    assert set(got) == {"45.12.3.7", "2a02:1:2:3::/64"}
    assert got["2a02:1:2:3::/64"] == "signed in (plex)"


def test_edge_signins_from_cloud_networks_are_left_out_but_plex_and_ssh_are_kept(db):
    _signin(db, "34.1.1.1")                                 # an edge 2xx fetched by Google
    _signin(db, "34.1.1.2", source="plex")                  # a Plex session through a cloud VPN: still the family
    _signin(db, "45.12.3.7")                                # an edge sign-in from a home line
    geo = FakeGeo({"34.1.1.1": "US|Google LLC", "34.1.1.2": "US|Google LLC", "45.12.3.7": "CA|TELUS"})
    assert set(geofence.signin_entries(db, NOW, geo)) == {"34.1.1.2", "45.12.3.7"}


def test_a_second_opinion_lets_in_what_dbip_puts_in_an_allowed_country_but_never_tor(db):
    _signin(db, "45.12.9.9", source="plex")  # a family member on "Home ISP"
    _edge(db, "45.12.3.20", "SG")          # Cloudflare: Singapore; DB-IP: New Zealand, on Home ISP -> trusted
    _edge(db, "45.12.3.21", "DE")          # both say outside -> stays blocked
    _edge(db, "45.12.3.22", "T1")          # Tor exit that DB-IP places in the US -> stays blocked
    _edge(db, "45.12.3.23", "SG", age=8 * DAY)   # disagreement too long ago
    _edge(db, "45.12.3.24", "CA", status=200)    # Cloudflare already allows it
    geo = FakeGeo({"45.12.3.20": "NZ", "45.12.3.21": "DE", "45.12.3.22": "US", "45.12.3.23": "NZ",
                   "45.12.3.24": "CA", "45.12.9.9": "NZ"})
    got = geofence.second_opinion_entries(db, NOW, {"US", "CA", "JP", "AU", "NZ"}, geo)
    assert got == {"45.12.3.20": "second opinion: Cloudflare says SG, DB-IP says NZ"}


def test_scanners_on_cloud_networks_and_strange_networks_get_no_second_opinion(db):
    _signin(db, "45.12.9.9", source="plex")
    _signin(db, "34.1.1.1")                                  # a sign-in fetched through Google: not a family network
    _edge(db, "198.235.24.1", "BE")                          # Palo Alto's scanner; DB-IP: US, "Google LLC"
    _edge(db, "45.20.1.1", "SG")                             # DB-IP: NZ, but a network no family member uses
    geo = FakeGeo({"45.12.9.9": "NZ|Home ISP", "34.1.1.1": "US|Google LLC", "198.235.24.1": "US|Google LLC",
                   "45.20.1.1": "NZ|Other ISP"})
    assert geofence.family_networks(db, NOW, geo) == {"Home ISP"}
    assert geofence.second_opinion_entries(db, NOW, {"US", "NZ"}, geo) == {}


def test_without_geo_data_there_is_no_second_opinion(db):
    _edge(db, "45.12.3.20", "SG")
    class NoGeo:
        conn = None
    assert geofence.second_opinion_entries(db, NOW, {"NZ"}, NoGeo()) == {}


def test_config_allow_entries_come_first_and_bad_ones_are_dropped(db):
    _signin(db, "45.12.3.7")
    cfg = {**CFG, "allow": ["45.12.4.0/24", "not an ip", "45.12.3.7"]}
    items, counts = geofence.wanted(db, NOW, cfg, FakeGeo({}))
    assert items == [("45.12.3.7", "allowed in config"), ("45.12.4.0/24", "allowed in config")]
    assert counts == {"allow": 2, "signin": 0, "second": 0}     # the sign-in is already covered by the config entry


def test_rules_are_checked_per_zone():
    cf = FakeCF(rules={"z1": [RULE], "z2": [{**RULE, "enabled": False}]})
    assert geofence.check_rules(cf, cf.zones(), "homelab_trusted") == {"one.test": "ok", "two.test": "disabled"}
    cf = FakeCF(rules={"z1": [{**RULE, "expression": "(not ip.src.country in {\"US\"})"}], "z2": []})
    assert geofence.check_rules(cf, cf.zones(), "homelab_trusted") == {"one.test": "no-list", "two.test": "missing"}
    cf = FakeCF(fail="rules")
    assert set(geofence.check_rules(cf, cf.zones(), "homelab_trusted").values()) == {"unreadable:http-403"}


def test_sync_writes_the_list_once_and_again_only_when_it_changes(db):
    _signin(db, "45.12.3.7")
    cf = FakeCF()
    assert geofence.sync(db, NOW, cf, CFG, geo=FakeGeo({})) == "ok"
    assert cf.writes == [[("45.12.3.7", "signed in (edge)")]]
    assert geofence.sync(db, NOW + 300, cf, CFG, geo=FakeGeo({})) == "ok"
    assert len(cf.writes) == 1                        # nothing changed: no write
    _signin(db, "45.12.3.8", source="sshd")
    geofence.sync(db, NOW + 600, cf, CFG, geo=FakeGeo({}))
    assert len(cf.writes) == 2 and len(cf.writes[1]) == 2
    st = geofence.state(db)
    assert st["rules"] == {"one.test": "ok", "two.test": "ok"} and st["trusted"]["signin"] == 2 and st["synced"] == NOW + 600


def test_sync_problems_make_the_source_stale_and_a_failed_write_is_retried(db):
    _signin(db, "45.12.3.7")
    cf = FakeCF(rules={"z1": [RULE], "z2": []}, fail="write")
    status = geofence.sync(db, NOW, cf, CFG, geo=FakeGeo({}))
    assert status.startswith("stale:") and "missing:two.test" in status and "list-http-403" in status
    cf.fail = None
    geofence.sync(db, NOW + 300, cf, CFG, geo=FakeGeo({}))
    assert len(cf.writes) == 1                        # the failed write left the digest unset, so it was retried
    store.meta_set(db, geofence.DIGEST_KEY, "")
    assert geofence.sync(db, NOW, FakeCF(list_id=None), CFG, geo=FakeGeo({})).endswith("list-missing")


def test_no_config_or_no_cloudflare_skips(db):
    assert geofence.sync(db, NOW, None, CFG) == "skipped"
    assert geofence.sync(db, NOW, FakeCF(), None) == "skipped"


def test_wide_countries_count_for_the_second_opinion_and_are_recorded(db):
    assert geofence.every_allowed(CFG) == {"US", "CA", "JP", "AU", "NZ"}
    geofence.sync(db, NOW, FakeCF(), CFG, geo=FakeGeo({}))
    st = geofence.state(db)
    assert st["countries"] == ["CA", "US"] and st["wide"] == {"hosts": ["photos.test"], "countries": ["AU", "JP", "NZ"]}


# ---- the host table (ports that never pass through Cloudflare) ----------------------------------------------------------

import sqlite3 as _sqlite3
import subprocess as _subprocess


def _geo_db(path, rows):
    conn = _sqlite3.connect(path)
    conn.execute("CREATE TABLE city (family INTEGER, start_hex TEXT, end_hex TEXT, country TEXT, region TEXT, city TEXT)")
    for family, lo, hi, country in rows:
        width = 8 if family == 4 else 32
        conn.execute("INSERT INTO city VALUES (?,?,?,?,'','')", (family, format(lo, f"0{width}x"), format(hi, f"0{width}x"),
                                                                 country))
    conn.commit()
    conn.close()
    geofence._RANGES.clear()
    return path


GEO_ROWS = [
    (4, 0x2D000000, 0x2D0000FF, "NZ"), (4, 0x2D000100, 0x2D0001FF, "NZ"),   # adjacent: merged into one range
    (4, 0x2E000000, 0x2E0000FF, "DE"),                                      # not allowed
    (6, 0x2A020000 << 96, (0x2A020001 << 96) - 1, "CA"),
]


class HostSh:
    def __init__(self, present=False, load_rc=0):
        self.present = present
        self.load_rc = load_rc
        self.calls = []
        self.loaded = []

    def __call__(self, cmd, timeout=60, check=False, input_=None, env=None):
        self.calls.append(list(cmd))
        if cmd[:3] == ["nft", "list", "chain"]:
            out = "counter packets 3 bytes 1\ncounter packets 4 bytes 2\n" if self.present else ""
            return _subprocess.CompletedProcess(cmd, 0 if self.present else 1, out, "")
        if cmd[:2] == ["nft", "-f"]:
            self.loaded.append(input_)
            if self.load_rc == 0:
                self.present = True
            return _subprocess.CompletedProcess(cmd, self.load_rc, "", "")
        if cmd[:3] == ["nft", "delete", "table"]:
            self.present = False
        return _subprocess.CompletedProcess(cmd, 0, "", "")


HCFG = {**CFG, "host_ports": [32400, 2283], "host_countries": ["US", "CA", "JP", "AU", "NZ"]}


def test_the_host_script_allows_countries_trusted_and_private_and_drops_the_rest(tmp_path):
    path = _geo_db(tmp_path / "g.db", GEO_ROWS)
    ranges = geofence.country_ranges(path, {"NZ", "CA"})
    assert ranges[4] == [(0x2D000000, 0x2D0001FF)]
    script = geofence.host_script([32400, 2283], ranges, ["46.1.1.1", "2a03:1:2:3::/64"])
    assert script.startswith("table inet geofence {}\ndelete table inet geofence\n")
    assert "45.0.0.0-45.0.1.255" in script and "46.1.1.1" in script and "192.168.0.0-192.168.255.255" in script
    assert "46.0.0.0-" not in script                                 # Germany's range is not in it
    assert "tcp dport { 2283, 32400 } ct state new ip saddr != @allow4 counter drop" in script
    assert "ip6 saddr != @allow6" in script and "hook prerouting priority -110" in script


def test_sync_host_loads_once_and_again_only_when_it_changed_or_vanished(db, tmp_path):
    path = _geo_db(tmp_path / "g.db", GEO_ROWS)
    sh = HostSh()
    st, problems = geofence.sync_host(db, HCFG, ["46.1.1.1"], sh, geo_path=path)
    assert problems == [] and st["status"] == "ok" and st["drops"] == 7 and len(sh.loaded) == 1
    geofence.sync_host(db, HCFG, ["46.1.1.1"], sh, geo_path=path)
    assert len(sh.loaded) == 1                                       # same contents, table present: no reload
    geofence.sync_host(db, HCFG, ["46.1.1.2"], sh, geo_path=path)
    assert len(sh.loaded) == 2                                       # the trusted list changed
    sh.present = False                                               # a reboot emptied nft
    geofence.sync_host(db, HCFG, ["46.1.1.2"], sh, geo_path=path)
    assert len(sh.loaded) == 3


def test_sync_host_fails_open_without_geo_data_and_removes_itself_without_ports(db, tmp_path):
    sh = HostSh(present=True)
    st, problems = geofence.sync_host(db, HCFG, [], sh, geo_path=tmp_path / "missing.db")
    assert st["status"] == "no-geo" and problems == ["host-no-geo"]
    assert ["nft", "delete", "table", "inet", "geofence"] in sh.calls and not sh.loaded
    sh = HostSh(present=True)
    st, problems = geofence.sync_host(db, {**HCFG, "host_ports": []}, [], sh)
    assert st["status"] == "off" and problems == [] and ["nft", "delete", "table", "inet", "geofence"] in sh.calls


def test_an_nft_failure_is_a_problem_and_is_retried(db, tmp_path):
    path = _geo_db(tmp_path / "g.db", GEO_ROWS)
    sh = HostSh(load_rc=1)
    st, problems = geofence.sync_host(db, HCFG, [], sh, geo_path=path)
    assert st["status"] == "error" and problems == ["host-nft"]
    sh.load_rc = 0
    st, problems = geofence.sync_host(db, HCFG, [], sh, geo_path=path)
    assert st["status"] == "ok" and len(sh.loaded) == 2


def test_the_host_half_runs_even_when_cloudflare_is_down(db, tmp_path, monkeypatch):
    path = _geo_db(tmp_path / "g.db", GEO_ROWS)
    monkeypatch.setattr(geofence.webgeo, "db_path", lambda: path)

    class DownCF(FakeCF):
        def zones(self):
            raise CFUnavailable("network")
    sh = HostSh()
    status = geofence.sync(db, NOW, DownCF(), HCFG, geo=FakeGeo({}), sh=sh)
    assert status == "stale:zones-network" and sh.loaded
    assert geofence.state(db)["host"]["status"] == "ok"
