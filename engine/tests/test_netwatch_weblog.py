"""Tests for the per-domain access-log export (ohmz.cloud, ohmzhomelab.ca): parsing, filtering, UA parsing, network enrichment, Cloudflare rows and tags."""
import conftest  # noqa: F401  (points HOMELAB_MAINT_* at tmp dirs before homelab_maint.core is imported)

import sqlite3

from homelab_maint.netwatch import store, weblog

HOME = "home.ohmz.cloud"
CFG = {"web_origins": {HOME: "omar-iqbal", "aipublic.ohmz.cloud": "owui-public-gate"},
       "signin": {"hosts": ["tday.ohmz.cloud", "maintainer.ohmzhomelab.ca"]}}

NOW = 1798761600 + 1234
LINE = (
    '8.8.8.8 - - [21/Oct/2026:12:49:03 -0400] "GET /work/tday/ HTTP/1.1" 200 1234 '
    '"https://example.test/" "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 '
    '(KHTML, like Gecko) Version/27.2 Safari/605.1.15" "8.8.8.8"'
)
LINE2 = (
    '1.1.1.1 - - [21/Oct/2026:12:49:04 -0400] "GET / HTTP/1.1" 200 15379 '
    '"-" "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0 Safari/537.36" "1.1.1.1"'
)
LINE_NOW = 1793033400  # 2026-10-21 17:30 UTC: the lines above are inside its 7-day window
PROBE = (
    '192.168.0.1 - - [21/Oct/2026:12:49:00 -0400] "GET / HTTP/1.1" 200 70264 '
    '"-" "homelab-maint-probe/1" "-"'
)


def test_parse_line():
    row = weblog.parse_line("2026-10-21T16:49:03.123456789Z " + LINE)
    assert row is not None
    assert row["ip"] == "8.8.8.8"
    assert row["path"] == "/work/tday/"
    assert row["status"] == 200
    assert row["referer"] == "https://example.test/"
    assert row["ts"] == int(weblog.datetime.strptime("21/Oct/2026:12:49:03 -0400", weblog._TIME).timestamp())


def test_parse_ua():
    assert weblog.parse_ua("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1") == ("iPhone", "Safari", "iOS")
    assert weblog.parse_ua("Mozilla/5.0 (X11; Linux x86_64) Chrome/154.0 Safari/537.36") == ("Desktop", "Chrome", "Linux")
    assert weblog.parse_ua("Googlebot/2.1") == ("Bot", "Bot", "Bot")
    assert weblog.parse_ua("") == ("", "", "")


class FakeGeo:
    conn = object()

    def lookup(self, ip):
        if ip == "8.8.8.8":
            return {"country": "US", "region": "California", "city": "Mountain View", "asn": 15169,
                    "org": "Salesforce.com, Inc."}
        return {"country": "US", "region": "California", "city": "San Francisco", "asn": 13335,
                "org": "Cloudflare, Inc."}

    def close(self):
        pass


def test_build_web_filters_probes_and_enriches():
    doc = weblog.build_web(now=LINE_NOW, logs={HOME: [PROBE, LINE, LINE2]}, geo=FakeGeo(), db=_db(), cfg=CFG)
    assert doc["available"] is True
    assert len(doc["rows"]) == 2
    assert doc["rows"][0]["ip"] == "1.1.1.1"
    assert doc["rows"][0]["host"] == HOME
    assert doc["rows"][0]["source"] == "log"
    assert doc["rows"][0]["browser"] == "Chrome"
    assert doc["rows"][0]["city"] == "San Francisco"
    assert doc["rows"][0]["org"] == "Cloudflare, Inc."
    assert doc["rows"][1]["org"] == "Salesforce.com, Inc."
    assert doc["rows"][1]["country"] == "US"
    assert doc["sources"]["geo"]["status"] == "ok"


def test_build_web_empty_is_unavailable():
    doc = weblog.build_web(now=LINE_NOW, logs={HOME: [PROBE]}, geo=FakeGeo(), db=_db(), cfg=CFG)
    assert doc["available"] is False
    assert doc["rows"] == []
    assert doc["sources"]["logs"][HOME]["status"] == "empty"
    assert doc["sources"]["cloudflare"]["status"] == "empty"


# NOW is 2027-01-01 00:20:34 UTC; the log lines above are in October 2026, outside the 7-day window, so the newer tests use
# lines stamped near NOW.
RECENT = NOW - 600
HOUR = (int(NOW) // 3600) * 3600


def _nginx(ip, path, ua="Mozilla/5.0 (Windows NT 10.0) Chrome/154.0", xff="-", ts=RECENT):
    stamp = weblog.datetime.fromtimestamp(ts, weblog.datetime.now().astimezone().tzinfo).strftime(weblog._TIME)
    return f'{ip} - - [{stamp}] "GET {path} HTTP/1.1" 200 10 "-" "{ua}" "{xff}"'


def _db(edge=(), events=(), signins=()):
    db = sqlite3.connect(":memory:")
    db.executescript(store._SCHEMA)
    db.executemany("INSERT INTO edge VALUES (?, 'z', ?, ?, 'US', 0, ?, ?, ?, 100)", edge)
    db.executemany("INSERT INTO events (ts, kind, src, dst, dport, detail) VALUES (?, 'cf_security', ?, ?, 443, ?)", events)
    db.executemany("INSERT INTO signins VALUES (?, 'edge:tday.ohmz.cloud', ?)", signins)
    return db


def test_client_ip_takes_the_appended_forwarded_entry():
    bridge = weblog.parse_line(_nginx("172.16.240.1", "/", xff="6.6.6.6, 9.9.9.9"))
    assert weblog.client_ip(bridge) == "9.9.9.9"         # Cloudflare appends the real client last; the first is client-chosen
    direct = weblog.parse_line(_nginx("8.8.8.8", "/", xff="9.9.9.9"))
    assert weblog.client_ip(direct) == "8.8.8.8"
    lan = weblog.parse_line(_nginx("192.168.0.5", "/"))
    assert weblog.client_ip(lan) == ""


def test_cloudflare_rows_cover_hosts_without_a_log_and_merge_per_hour():
    db = _db(edge=[
        (HOUR, "tday.ohmz.cloud", "9.9.9.9", 200, "other", 3),
        (HOUR, "tday.ohmz.cloud", "9.9.9.9", 404, "auth_login", 2),
        (HOUR, "maintainer.ohmzhomelab.ca", "9.9.9.9", 200, "other", 5),   # another zone: left out
        (HOUR - 30 * 86400, "tday.ohmz.cloud", "9.9.9.9", 200, "other", 1),   # older than the window
    ])
    doc = weblog.build_web(now=NOW, logs={HOME: []}, geo=FakeGeo(), db=db, cfg=CFG)
    assert [(r["host"], r["source"], r["count"], r["status"], r["path"]) for r in doc["rows"]] == [
        ("tday.ohmz.cloud", "cf", 5, 404, "auth_login,other")]
    assert doc["rows"][0]["stranger"] is True
    assert doc["sites"] == [{"host": "tday.ohmz.cloud", "private": True, "source": "cf", "requests": 5, "you": 0,
                             "visitors": 1, "strangers": 1, "blocked": 0, "last": HOUR, "tunnel": False, "port": None,
                             "app": "", "service": ""}]
    assert doc["private"] == ["tday.ohmz.cloud"]


def test_a_host_with_a_log_keeps_cloudflare_rows_only_before_the_log_starts():
    old = HOUR - 3 * 86400
    db = _db(edge=[(HOUR, HOME, "8.8.8.8", 200, "other", 1), (old, HOME, "1.1.1.1", 200, "other", 4)])
    doc = weblog.build_web(now=NOW, logs={HOME: [_nginx("8.8.8.8", "/cv")]}, geo=FakeGeo(), db=db, cfg=CFG)
    assert [(r["source"], r["ip"], r["count"]) for r in doc["rows"]] == [("log", "8.8.8.8", 1), ("cf", "1.1.1.1", 4)]
    assert doc["sites"][0]["source"] == "log"
    assert doc["sites"][0]["requests"] == 5


def test_you_stranger_and_blocked_tags():
    me_v6 = "2600:4040:707d:e00::1"
    db = _db(
        edge=[(HOUR, "tday.ohmz.cloud", "2600:4040:707d:e00:abcd::9", 200, "auth_api", 7),
              (HOUR, "tday.ohmz.cloud", "5.5.5.5", 403, "auth_login", 1)],
        events=[(RECENT, "5.5.5.5", "tday.ohmz.cloud", "block/firewallManaged"),
                (RECENT, "5.5.5.5", "tday.ohmz.cloud", "link_maze_injected/linkMaze"),   # not a block
                (RECENT, "5.5.5.5", "drive.ohmzhomelab.ca", "block/firewallManaged")],   # another zone
        signins=[(me_v6, NOW - 86400)],
    )
    doc = weblog.build_web(now=NOW, logs={HOME: []}, geo=FakeGeo(), db=db, cfg=CFG)
    by_ip = {r["ip"]: r for r in doc["rows"]}
    mine = by_ip["2600:4040:707d:e00:abcd::9"]                        # same /64 as the sign-in
    assert (mine["you"], mine["stranger"], mine["blocked"]) == (True, False, 0)
    other = by_ip["5.5.5.5"]
    assert (other["you"], other["stranger"], other["blocked"]) == (False, True, 1)
    site = doc["sites"][0]
    assert (site["requests"], site["you"], site["visitors"], site["strangers"], site["blocked"]) == (8, 7, 1, 1, 1)


def test_rows_are_capped_but_site_totals_are_not(monkeypatch):
    monkeypatch.setattr(weblog, "ROWS_MAX", 2)
    db = _db(edge=[(HOUR - h * 3600, "sure-demo.ohmz.cloud", "9.9.9.9", 200, "other", 1) for h in range(5)])
    doc = weblog.build_web(now=NOW, logs={HOME: []}, geo=FakeGeo(), db=db, cfg=CFG)
    assert len(doc["rows"]) == 2
    assert doc["total"] == 5
    assert doc["sites"][0]["requests"] == 5


def test_no_store_still_publishes_the_logs():
    doc = weblog.build_web(now=NOW, logs={HOME: [_nginx("8.8.8.8", "/")]}, geo=FakeGeo(), cfg=CFG)
    assert doc["available"] is True
    assert doc["sources"]["cloudflare"]["status"] == "missing"


def test_the_homelab_domain_gets_its_own_rows_ports_and_quiet_hosts():
    db = _db(
        edge=[(HOUR, "sonarr.ohmzhomelab.ca", "9.9.9.9", 200, "other", 4),
              (HOUR, "tday.ohmz.cloud", "9.9.9.9", 200, "other", 3)],               # the other domain: left out
        events=[(RECENT, "9.9.9.9", "sonarr.ohmzhomelab.ca", "block/firewallManaged")])
    tunnel = weblog.parse_ingress({"config": {"ingress": [
        {"hostname": "sonarr.ohmzhomelab.ca", "service": "http://localhost:8989"},
        {"hostname": "Goodreads.ohmzhomelab.ca", "service": "http://127.0.0.1:8091"},
        {"hostname": "tday.ohmz.cloud", "service": "http://localhost:2525"},
        {"service": "http_status:404"}]}})
    doc = weblog.build_web(now=NOW, logs={}, geo=FakeGeo(), db=db, cfg=CFG, domain="ohmzhomelab.ca", tunnel=tunnel,
                           owners={8989: "sonarr"})
    assert doc["domain"] == "ohmzhomelab.ca"
    assert [(r["host"], r["port"], r["count"], r["blocked"]) for r in doc["rows"]] == [("sonarr.ohmzhomelab.ca", 8989, 4, 1)]
    assert doc["private"] == ["maintainer.ohmzhomelab.ca"]
    assert [(s["host"], s["requests"], s["port"], s["app"], s["tunnel"]) for s in doc["sites"]] == [
        ("sonarr.ohmzhomelab.ca", 4, 8989, "sonarr", True),
        ("goodreads.ohmzhomelab.ca", 0, 8091, "", True)]                       # reached by nobody, still listed
    assert doc["sites"][1]["last"] is None
    assert doc["sources"]["tunnel"] == {"status": "ok", "error": None, "hosts": 2}
    assert doc["sources"]["logs"] == {}


def test_parse_ingress_ports():
    got = weblog.parse_ingress({"ingress": [
        {"hostname": "a.x", "service": "https://localhost:5464"},
        {"hostname": "b.x", "service": "http://localhost"},
        {"hostname": "c.x", "service": "http://10.0.0.5:80"},                     # not this server
        {"hostname": "a.x", "service": "http://localhost:1"}]})                   # first rule wins, as in cloudflared
    assert {h: v["port"] for h, v in got.items()} == {"a.x": 5464, "b.x": 80, "c.x": None}


def test_port_owners_prefers_the_container(monkeypatch):
    import subprocess
    monkeypatch.setattr(weblog, "_no_shell", lambda: False)
    cid = "a" * 64
    out = {"docker": (f"{'b' * 64}\tsonarr\t0.0.0.0:8989->8989/tcp, [::]:8989->8989/tcp\n"
                      f"{'c' * 64}\tsure-web\t127.0.0.1:7301->3000/tcp\n{'d' * 64}\tworker\t3000/tcp\n"
                      f"{cid}\thomarr\t\n"),
           "ss": ('LISTEN 0 4096 0.0.0.0:8989 0.0.0.0:* users:(("docker-proxy",pid=1,fd=8))\n'
                  'LISTEN 0 511 0.0.0.0:7575 0.0.0.0:* users:(("nginx",pid=3,fd=6),("nginx",pid=4,fd=6))\n'
                  'LISTEN 0 4096 *:32400 *:* users:(("Plex Media Serv",pid=2,fd=9))\n')}
    monkeypatch.setattr(weblog.core, "sh", lambda cmd, timeout=0: subprocess.CompletedProcess(cmd, 0, out[cmd[0]], ""))
    monkeypatch.setattr(weblog, "_cgroup_container", lambda pid: cid if pid == "3" else "")
    assert weblog.port_owners() == {8989: "sonarr", 7301: "sure-web", 7575: "homarr", 32400: "Plex Media Serv"}


def test_the_page_shows_the_country_block_for_its_own_zone(tmp_path):
    import json as _json
    from homelab_maint.netwatch import geofence as _gf, store as _store
    from homelab_maint.netwatch.model import EdgeRow as _Edge
    db = _store.open_db(tmp_path / "g.db")
    now = 1_800_000_000.0
    assert weblog._geofence(db, now, "ohmz.cloud") == {"status": "off"}
    _store.meta_set(db, _gf.STATE_KEY, _json.dumps({
        "countries": ["CA", "US"], "wide": {"hosts": ["photos.ohmz.cloud"], "countries": ["NZ"]},
        "rules": {"ohmz.cloud": "ok", "ohmzhomelab.ca": "missing"},
        "trusted": {"allow": 0, "signin": 3, "second": 1}, "problems": ["missing:ohmzhomelab.ca"], "checked": now}))
    _store.upsert_edge(db, [
        _Edge(int(now) - 600, "z", "photos.ohmz.cloud", "45.1.1.1", "DE", 0, 403, "", 4, 0),
        _Edge(int(now) - 600, "z", "photos.ohmz.cloud", "45.1.1.2", "CA", 0, 403, "", 9, 0),   # allowed country: not counted
        _Edge(int(now) - 600, "z", "photos.ohmz.cloud", "45.1.1.4", "NZ", 0, 403, "", 5, 0),   # allowed on photos only
        _Edge(int(now) - 600, "z", "sure.ohmz.cloud", "45.1.1.5", "NZ", 0, 403, "", 3, 0),     # not allowed on other hosts
        _Edge(int(now) - 600, "z", "a.ohmzhomelab.ca", "45.1.1.3", "FR", 0, 403, "", 2, 0),   # other domain
    ])
    got = weblog._geofence(db, now, "ohmz.cloud")
    assert got["rule"] == "ok" and got["status"] == "problem"       # the other zone's problem still shows
    assert got["blocked_24h"] == {"requests": 7, "countries": [["DE", 4], ["NZ", 3]]}
    assert got["wide"] == {"hosts": ["photos.ohmz.cloud"], "countries": ["NZ"]}
    other = weblog._geofence(db, now, "ohmzhomelab.ca")
    assert other["rule"] == "missing" and other["wide"] is None
    db.close()
