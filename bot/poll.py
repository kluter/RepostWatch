#!/usr/bin/env python3
"""Poll public ATS job feeds, diff against the previous snapshot, append structural events.

Tracks job-posting metadata only (no content scraping): when roles open, close,
and get republished with a fresh timestamp or a new job id.

Data layout, per company:
    data/{slug}/current_state.json  -- overwritten every run; normalized snapshot of listed jobs
    data/{slug}/events.jsonl        -- append-only event log, one JSON object per line
    data/index.json                 -- list of tracked companies, for the dashboard
"""

import email.utils
import hashlib
import json
import re
import sys
import time
import unicodedata
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

# Feeds are untrusted XML: defusedxml refuses entity-expansion / external-entity tricks.
# Its parse errors are still ET.ParseError; a refused construct raises DefusedXmlException.
from defusedxml import DefusedXmlException
from defusedxml.ElementTree import fromstring as xml_fromstring

ROOT = Path(__file__).resolve().parent.parent   # repo root: bot/ sits one level down
DATA_DIR = ROOT / "data"
GEOCACHE_PATH = DATA_DIR / "geocache.json"

# A close followed by a reappearance of the same TITLE+LOCATION (under a different job id)
# within this window counts as a republish. The same job id coming back is always a
# republish, however long it was gone: that is the identical posting, observed returning.
REPUBLISH_WINDOW_DAYS = 60

# A healthy feed that suddenly lists zero jobs is usually a hiccup. Only after this many
# consecutive empty polls is the empty board believed and every listed role closed.
EMPTY_CONFIRM_POLLS = 3

# Fields whose change on the same job id is recorded as an `edited` event (an HR touch).
# Department is left out on purpose: adapters re-derive it (e.g. Workable's function
# fallback), so a change there is as likely ours as theirs.
EDIT_FIELDS = ("title", "location", "workplace_type", "description_sha256")
# If more than this share of a company's postings change description in a single poll,
# it is a feed-wide template change (boilerplate footer, encoding), not per-role edits.
TEMPLATE_CHANGE_SHARE = 0.5

USER_AGENT = "RepostWatch (public ATS metadata poller; github.com/kluter/RepostWatch)"


# --------------------------------------------------------------------------- helpers

def norm(s: str) -> str:
    """Lowercase ascii slug: 'Forward Deployed  Engineer, Berlin' -> 'forward-deployed-engineer-berlin'."""
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def parse_ts(s: str):
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def make_lineage_key(title: str, location: str) -> str:
    """Stable identity for a role across republishes (job ids regenerate every time)."""
    return f"{norm(title)}@{norm(location)}"


def lineage_key(job: dict) -> str:
    return make_lineage_key(job["title"], job["location"])


def http_get_json(url: str) -> dict:
    req = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urlopen(req, timeout=60) as resp:
        return json.load(resp)


def http_get_bytes(url: str) -> bytes:
    req = Request(url, headers={"User-Agent": USER_AGENT})
    with urlopen(req, timeout=60) as resp:
        return resp.read()


# multi-location separators: a semicolon, or a space-flanked dash/slash/pipe
# (hyphen, en dash, em dash). Space-flanked so hyphenated names like Baden-Baden survive.
_LOC_SPLIT = re.compile(r"\s*;\s*|\s+[-–—/|]\s+")


def primary_location(loc: str) -> str:
    """First city of a multi-location string: 'Munich – Berlin – London' -> 'Munich',
    'Barcelona; Berlin; Paris' -> 'Barcelona'. Single 'City, Country' is left intact so it
    still geocodes precisely."""
    if not loc:
        return ""
    return _LOC_SPLIT.split(loc)[0].strip()


_CORP = re.compile(r"\b(GmbH|mbH|AG|Inc\.?|Ltd\.?|LLC|Co\.?|Office|HQ)\b", re.I)


def _common_leading_words(strings: list[str]) -> int:
    """How many leading whitespace-split words all strings share (e.g. a company prefix)."""
    splits = [s.split() for s in strings if s.split()]
    if len(splits) < 2:
        return 0
    n = 0
    for i in range(min(len(s) for s in splits) - 1):   # never strip the whole string
        if all(s[i] == splits[0][i] for s in splits):
            n += 1
        else:
            break
    return n


def _clean_office(office: str, prefix_n: int) -> str:
    """Turn a Personio office label into a geocodable place:
    'LiveEO GmbH Berlin (Onsite)' -> 'Berlin', 'LiveEO United Kingdom (Remote)' -> 'United Kingdom'."""
    words = office.split()[prefix_n:]
    s = re.sub(r"\s*\([^)]*\)\s*", " ", " ".join(words))   # drop the (Onsite)/(Remote) mode
    s = _CORP.sub("", s)                                    # drop corporate tokens
    return re.sub(r"\s{2,}", " ", s).strip(" ,.-")         # trim stray spaces/punctuation


def _xml_text(parent, tag: str) -> str:
    """Stripped text of parent's first <tag> child, or "" when the tag is missing or empty."""
    el = parent.find(tag)
    return (el.text or "").strip() if el is not None else ""


def normalize_job(job_id, title, location, published_at, url,
                  department="", team="", is_remote=False, desc="") -> dict:
    """Common normalized shape every adapter emits (metadata only)."""
    title = (title or "").strip()
    location = (location or "").strip()
    return {
        "job_id": str(job_id or ""),
        "lineage_key": make_lineage_key(title, location),
        "title": title,
        "department": (department or "").strip(),
        "team": (team or "").strip(),
        "location": location,
        "secondary_locations": [],
        "employment_type": "",
        "workplace_type": "",
        "is_remote": bool(is_remote),
        "published_at": published_at or "",
        "url": url or "",
        "description_sha256": hashlib.sha256((desc or "").encode("utf-8")).hexdigest(),
    }


# --------------------------------------------------------------------------- ATS adapters
# Each adapter fetches one board and returns a list of normalized job dicts
# (metadata only; descriptions are reduced to a hash for future fuzzy matching).

def fetch_ashby(board: str) -> list[dict]:
    raw = http_get_json(f"https://api.ashbyhq.com/posting-api/job-board/{board}")
    jobs = []
    for j in raw.get("jobs", []):
        if not j.get("isListed", True):
            continue
        wt = j.get("workplaceType") or ""
        # Ashby's isRemote is also true for Hybrid; only a fully remote role counts as remote
        # (hybrid still binds you to an office). Fall back to isRemote when no workplaceType.
        remote = (wt == "Remote") if wt else bool(j.get("isRemote"))
        job = normalize_job(
            j.get("id"), j.get("title"), j.get("location"), j.get("publishedAt"), j.get("jobUrl"),
            department=j.get("department"), team=j.get("team"), is_remote=remote,
            desc=j.get("descriptionPlain"))
        job["secondary_locations"] = [s.get("location", "") for s in j.get("secondaryLocations") or []]
        job["employment_type"] = j.get("employmentType") or ""
        job["workplace_type"] = wt
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_greenhouse(board: str) -> list[dict]:
    base = f"https://boards-api.greenhouse.io/v1/boards/{board}"
    data = http_get_json(f"{base}/jobs")
    dept_of = {}                       # the /jobs list omits departments; enrich from /departments
    try:
        for d in http_get_json(f"{base}/departments").get("departments", []):
            for j in d.get("jobs", []):
                dept_of[str(j.get("id"))] = d.get("name", "")
    except (OSError, json.JSONDecodeError) as exc:
        # optional enrichment: the jobs still poll without it, but say so instead of going blank
        print(f"  greenhouse/{board}: departments unavailable ({exc}); continuing without them",
              file=sys.stderr)
    jobs = []
    for j in data.get("jobs", []):
        jid = str(j.get("id"))
        loc = primary_location((j.get("location") or {}).get("name", ""))
        jobs.append(normalize_job(
            jid, j.get("title"), loc,
            j.get("first_published") or j.get("updated_at") or "",
            j.get("absolute_url"),
            department=dept_of.get(jid, ""), is_remote="remote" in (loc or "").lower()))
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_recruitee(board: str) -> list[dict]:
    raw = http_get_json(f"https://{board}.recruitee.com/api/offers/")
    jobs = []
    for o in raw.get("offers", []):
        if o.get("status") != "published":
            continue
        city, country = (o.get("city") or "").strip(), (o.get("country") or "").strip()
        loc = ", ".join(x for x in (city, country) if x)
        pub = o.get("published_at") or o.get("created_at") or ""
        if pub.endswith(" UTC"):        # "2026-07-02 13:00:52 UTC" -> ISO
            pub = pub[:-4].strip().replace(" ", "T") + "+00:00"
        # Recruitee flags remote / hybrid / on_site separately; a hybrid role is not remote.
        wt = "Hybrid" if o.get("hybrid") else "Remote" if o.get("remote") else "OnSite" if o.get("on_site") else ""
        job = normalize_job(
            o.get("id"), o.get("title"), loc, pub, o.get("careers_url"),
            department=o.get("department"), is_remote=(wt == "Remote"),
            desc=o.get("description"))
        job["workplace_type"] = wt
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_personio(board: str) -> list[dict]:
    root = xml_fromstring(http_get_bytes(f"https://{board}.jobs.personio.de/xml"))
    positions = root.findall(".//position")

    # offices are labels like "LiveEO GmbH Berlin (Onsite)"; strip the shared company
    # prefix + corporate tokens + mode so the location is a geocodable place.
    prefix_n = _common_leading_words([re.sub(r"\s*\([^)]*\)\s*$", "", _xml_text(p, "office")) for p in positions])
    jobs = []
    for p in positions:
        jid, office = _xml_text(p, "id"), _xml_text(p, "office")
        url = f"https://{board}.jobs.personio.de/job/{jid}" if jid else ""
        # the office label carries the mode in parentheses: "(Onsite)", "(Hybrid)", "(Remote)"
        mode = re.search(r"\((remote|hybrid|on-?site)\)", office, re.I)
        wt = {"remote": "Remote", "hybrid": "Hybrid"}.get(mode.group(1).lower(), "OnSite") if mode else ""
        job = normalize_job(
            jid, _xml_text(p, "name"), _clean_office(office, prefix_n), _xml_text(p, "createdAt"), url,
            department=_xml_text(p, "department"),
            is_remote=(wt == "Remote") if wt else ("remote" in office.lower() and "hybrid" not in office.lower()),
            desc=_xml_text(p, "jobDescriptions"))
        job["workplace_type"] = wt
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_teamtailor(board: str) -> list[dict]:
    # board is the careers host, e.g. "careers.open-cosmos.com"
    TT = "{https://teamtailor.com/locations}"
    root = xml_fromstring(http_get_bytes(f"https://{board}/jobs.rss"))
    jobs = []
    for it in root.findall(".//item"):
        pub = _xml_text(it, "pubDate")
        if pub:
            try:
                pub = email.utils.parsedate_to_datetime(pub).isoformat()
            except (TypeError, ValueError):
                pass
        # <tt:locations> holds one or more <tt:location> children; take the first's name
        loc = ""
        locs_el = it.find(TT + "locations")
        if locs_el is not None:
            first = locs_el.find(TT + "location")
            if first is not None:
                loc = _xml_text(first, TT + "name")
                if not loc:
                    city = _xml_text(first, TT + "city")
                    country = _xml_text(first, TT + "country")
                    loc = ", ".join(x for x in (city, country) if x)
        # remoteStatus is none | hybrid | temporary | fully. Only "fully" is a remote role:
        # hybrid binds you to an office, and "temporary" remote ends at one.
        remote = _xml_text(it, "remoteStatus").lower()
        wt = {"none": "OnSite", "hybrid": "Hybrid", "temporary": "Hybrid", "fully": "Remote"}.get(remote, "")
        job = normalize_job(
            _xml_text(it, "guid"), _xml_text(it, "title"), primary_location(loc), pub, _xml_text(it, "link"),
            department=_xml_text(it, TT + "department"), is_remote=(wt == "Remote"),
            desc=_xml_text(it, "description"))
        job["workplace_type"] = wt
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_workable(board: str) -> list[dict]:
    # board is the Workable account slug; the public widget feed needs no auth.
    data = http_get_json(f"https://apply.workable.com/api/v1/widget/accounts/{board}?details=true")
    # Workable lists a multi-city role once per city, all sharing one shortcode. Collapse them
    # into a single posting per shortcode so one role isn't counted several times (and its id
    # can't collide in the diff). Cities are merged; the alphabetically-first is the primary
    # location (stable regardless of feed order), the rest become secondary.
    # Some accounts leave Workable's department at its default, the company's own name
    # ("Capella" at Capella Space), which says nothing. Then fall back to the job function
    # (Engineering, Project Management, ...), which Workable always asks for.
    company = norm(data.get("name") or "")
    squash = lambda s: s.replace("-", "")
    board_key = squash(norm(board))                  # "capellaspace"

    def department_of(j: dict) -> str:
        dept = (j.get("department") or "").strip()
        d = norm(dept)
        # placeholder = empty, or the company's own name, matched against the account name
        # ("Capella Space") and, in case the response omits it, the board slug ("capellaspace")
        placeholder = (not d or d == company or company.startswith(d + "-")
                       or board_key.startswith(squash(d)))
        return (j.get("function") or "").strip() if placeholder else dept

    grouped, order = {}, []
    for j in data.get("jobs", []):
        if j.get("hidden"):
            continue
        code = j.get("shortcode") or ""
        if code not in grouped:
            grouped[code] = []
            order.append(code)
        grouped[code].append(j)
    jobs = []
    for code in order:
        variants = grouped[code]
        j = variants[0]
        remote = bool(j.get("telecommuting"))
        cities = []
        for v in variants:
            loc0 = (v.get("locations") or [{}])[0]
            city = (loc0.get("city") or v.get("city") or "").strip()
            country = (loc0.get("country") or v.get("country") or "").strip()
            place = ", ".join(x for x in (city, country) if x)
            if place and place not in cities:
                cities.append(place)
        cities.sort()
        location = cities[0] if cities else ("Remote" if remote else "")
        pub = j.get("published_on") or j.get("created_at") or ""
        if pub and "T" not in pub:                     # "2026-07-07" -> full ISO
            pub = pub + "T00:00:00+00:00"
        job = normalize_job(
            code, j.get("title"), location, pub,
            j.get("url") or j.get("shortlink") or f"https://apply.workable.com/j/{code}",
            department=department_of(j), is_remote=remote,
            desc=j.get("description") or "")
        job["secondary_locations"] = cities[1:]
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


def fetch_lever(board: str) -> list[dict]:
    """Lever's public postings API. board is the account slug in the feed URL
    (api.lever.co/v0/postings/{board}). The response is a JSON array; createdAt is epoch ms,
    and categories carries location / allLocations / department."""
    raw = http_get_json(f"https://api.lever.co/v0/postings/{board}?mode=json")
    jobs = []
    for j in raw:
        cats = j.get("categories") or {}
        loc = (cats.get("location") or "").strip()
        extra = [x.strip() for x in (cats.get("allLocations") or [])
                 if x and x.strip() and x.strip() != loc]
        ts = j.get("createdAt")
        pub = datetime.fromtimestamp(int(ts) / 1000, tz=timezone.utc).isoformat() if ts else ""
        wt = j.get("workplaceType") or ""
        job = normalize_job(
            j.get("id"), j.get("text"), loc, pub, j.get("hostedUrl"),
            department=cats.get("department") or "", team=cats.get("team") or "",
            is_remote=(wt == "remote") or ("remote" in loc.lower()),
            desc=j.get("descriptionPlain") or "")
        job["secondary_locations"] = extra
        job["workplace_type"] = wt
        jobs.append(job)
    jobs.sort(key=lambda j: j["job_id"])
    return jobs


ADAPTERS = {
    "ashby": fetch_ashby,
    "greenhouse": fetch_greenhouse,
    "recruitee": fetch_recruitee,
    "personio": fetch_personio,
    "teamtailor": fetch_teamtailor,
    "workable": fetch_workable,
    "lever": fetch_lever,
}


# --------------------------------------------------------------------------- events

def make_event(etype: str, company: str, source: str, job: dict, date_iso: str, **extra) -> dict:
    ev = {
        "date": date_iso,
        "type": etype,
        "company": company,
        "source": source,
        "job_id": job["job_id"],
        "title": job["title"],
        "location": job["location"],
        "department": job["department"],
        "published_at": job["published_at"],
        "lineage_key": lineage_key(job),
        "url": job.get("url", ""),
    }
    ev.update(extra)
    return ev


def load_history(events_path: Path):
    """One pass over the event log, returning three things:
      closes_by_lineage -- lineage_key -> datetime of its most recent 'closed'
      closes_by_id      -- job_id -> datetime of its most recent 'closed'
      seed              -- datetime of our first poll (the earliest event we recorded)
    A job that reappears after we saw its lineage OR its exact id close is an observed
    republish (the id survives a rename, which the lineage key does not). A job posted before
    the seed was already up when we started watching -- a straggler, part of the baseline."""
    closes_by_lineage, closes_by_id, seed = {}, {}, None
    if not events_path.exists():
        return closes_by_lineage, closes_by_id, seed
    for line in events_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        ev = json.loads(line)
        if ev.get("type") == "headcount_manual":
            continue
        ts = parse_ts(ev.get("date", ""))
        if ts is None:
            continue
        if seed is None or ts < seed:
            seed = ts
        if ev.get("type") == "closed":
            lk = ev.get("lineage_key")
            if lk and (lk not in closes_by_lineage or ts > closes_by_lineage[lk]):
                closes_by_lineage[lk] = ts
            jid = ev.get("job_id")
            if jid and (jid not in closes_by_id or ts > closes_by_id[jid]):
                closes_by_id[jid] = ts
    return closes_by_lineage, closes_by_id, seed


def pub_refreshed(old: str, new: str) -> bool:
    """Did a posting's publish timestamp really move? Both sides must be present: a date the
    feed stops sending (or only starts sending) is not HR republishing anything. When both
    parse, they are compared as instants, so a format-only change ('Z' vs '+00:00', added
    milliseconds, another offset for the same moment) is not a refresh."""
    if not old or not new or old == new:
        return False
    a, b = parse_ts(old), parse_ts(new)
    if a is not None and b is not None:
        return a != b
    return True


def diff_events(company, source, prev_jobs, cur_jobs, closes_by_lineage, closes_by_id, seed, now) -> list[dict]:
    prev_by_id = {j["job_id"]: j for j in prev_jobs}
    cur_by_id = {j["job_id"]: j for j in cur_jobs}
    now_iso = now.isoformat(timespec="seconds")
    events = []

    # Disappearances first, so an id rotation within a single poll
    # (old id gone, new id present, same role) resolves to closed + republished.
    for jid, job in prev_by_id.items():
        if jid not in cur_by_id:
            events.append(make_event("closed", company, source, job, now_iso))
            # this poll is the newest close on record for both keys
            closes_by_lineage[lineage_key(job)] = now
            closes_by_id[jid] = now

    # A feed-wide description change (template/boilerplate) would read as an edit of every
    # role; measure it first so it can be told apart from genuine per-role edits.
    common = [jid for jid in cur_by_id if jid in prev_by_id]
    desc_changed = sum(1 for jid in common
                       if prev_by_id[jid].get("description_sha256") != cur_by_id[jid].get("description_sha256"))
    template_change = len(common) >= 5 and desc_changed > len(common) * TEMPLATE_CHANGE_SHARE
    if template_change:
        print(f"  {company}: {desc_changed}/{len(common)} descriptions changed at once; "
              f"treating it as a feed-wide template change, not per-role edits", file=sys.stderr)

    for jid, job in cur_by_id.items():
        if jid not in prev_by_id:
            pub = parse_ts(job.get("published_at"))
            id_closed_at = closes_by_id.get(jid)
            lin_closed_at = closes_by_lineage.get(lineage_key(job))
            if id_closed_at is not None:
                # the very same posting (same ATS id) left the feed and came back: someone
                # unlisted and relisted it. Observed, so a republish, however long it was gone.
                events.append(make_event("republished", company, source, job, now_iso,
                                         mechanism="same_job_id"))
            elif lin_closed_at is not None and now - lin_closed_at <= timedelta(days=REPUBLISH_WINDOW_DAYS):
                # a role with this exact title+location closed recently and returns under a new
                # id. Only an observed repost: we never guess a repost from an old posting date.
                events.append(make_event("republished", company, source, job, now_iso,
                                         mechanism="new_job_id"))
            elif seed is not None and pub is not None and pub.date() < seed.date():
                # posted before we started watching this company: a straggler our first poll
                # missed, so it's part of the baseline, not a role we watched open.
                events.append(make_event("initialized", company, source, job, now_iso))
            else:
                events.append(make_event("opened", company, source, job, now_iso))
        else:
            prev = prev_by_id[jid]
            prev_pub = prev["published_at"]
            if pub_refreshed(prev_pub, job["published_at"]):
                # The observed ICEYE mechanism: the job never leaves the feed,
                # it just gets a fresh publishedAt.
                events.append(make_event("republished", company, source, job, now_iso,
                                         mechanism="published_at_changed",
                                         previous_published_at=prev_pub))
            changes = {}
            for field in EDIT_FIELDS:
                old, new = prev.get(field, ""), job.get(field, "")
                if old == new:
                    continue
                if field == "workplace_type" and not (old and new):
                    continue        # a field we only started reading, not an HR change
                if field == "description_sha256":
                    if template_change or not old:
                        continue
                    changes["description"] = {"from": old[:12], "to": new[:12]}
                else:
                    changes[field] = {"from": old, "to": new}
            if changes:
                # edited in place: same id, so no open/close, but HR touched the posting.
                # The stable identity is the job id; a role stays findable by every label it had.
                extra = {"changes": changes}
                if lineage_key(prev) != lineage_key(job):
                    extra["previous_lineage_key"] = lineage_key(prev)
                events.append(make_event("edited", company, source, job, now_iso, **extra))

    return events


# --------------------------------------------------------------------------- per-company run

def record_feed_outage(slug, source, board, state_path, exc, now_iso) -> dict:
    """A feed was unreachable. Keep the last-known snapshot but stamp it with the error, so the
    dashboard can show 'feed unavailable' (with the status received) instead of silently going
    stale. A reachable feed clears this again on the next successful poll."""
    code = getattr(exc, "code", None)                      # HTTPError carries .code (404, 500, …)
    if code:
        message = f"HTTP {code}"
    elif isinstance(exc, (json.JSONDecodeError, ET.ParseError, DefusedXmlException)):
        message = "invalid response"
    elif isinstance(exc, TimeoutError):
        message = "timed out"
    else:
        reason = getattr(exc, "reason", None)
        message = f"unreachable ({reason})" if reason else "unreachable"
    if state_path.exists():
        state = json.loads(state_path.read_text(encoding="utf-8"))
    else:
        state = {"company": slug, "source": source, "board": board,
                 "fetched_at": None, "job_count": 0, "jobs": []}
    state["feed_error"] = {"code": code, "message": message, "checked_at": now_iso}
    state_path.write_text(json.dumps(state, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"  {slug}: feed unavailable ({message}); kept last-known data, flagged on dashboard",
          file=sys.stderr)
    return {"slug": slug, "feed_error": message,
            "locations": [j.get("location", "") for j in state.get("jobs", [])]}


def run_company(cfg: dict, now: datetime) -> dict:
    slug, ats, board = cfg["slug"], cfg["ats"], cfg["board"]
    fetch = ADAPTERS.get(ats)
    if fetch is None:
        raise RuntimeError(f"no adapter for ats type {ats!r}")

    company_dir = DATA_DIR / slug
    company_dir.mkdir(parents=True, exist_ok=True)
    state_path = company_dir / "current_state.json"
    events_path = company_dir / "events.jsonl"
    now_iso = now.isoformat(timespec="seconds")

    try:
        cur_jobs = fetch(board)
    except (OSError, json.JSONDecodeError, ET.ParseError, DefusedXmlException) as exc:
        # any feed problem — unreachable, HTTP error (capella hit 404), timeout, or a garbage
        # response — is an external outage, not our bug: record it for the dashboard and keep
        # polling the rest. OSError covers HTTPError / URLError / timeouts / connection resets;
        # the two parse errors cover a 200 that returns unusable JSON or XML.
        return record_feed_outage(slug, ats, board, state_path, exc, now_iso)

    prev_state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else None
    # A snapshot that was never fetched successfully (fetched_at is None) is only an outage
    # placeholder written by record_feed_outage, so the first good fetch still seeds the log.
    if prev_state is not None and prev_state.get("fetched_at") is None:
        prev_state = None

    prev_jobs = None
    had_error = False                       # a prior outage we're now recovering from
    had_flags = False                       # a stale empty-feed counter to clear
    if prev_state is not None:
        prev_jobs = prev_state["jobs"]
        had_error = "feed_error" in prev_state
        had_flags = "empty_polls" in prev_state
        if not cur_jobs and prev_jobs and not had_error:
            # A *healthy* feed suddenly returning empty is far more likely a transient
            # outage than every role closing at once, so hold off: count consecutive empty
            # polls and only believe the empty board once it has persisted for
            # EMPTY_CONFIRM_POLLS runs (a company that genuinely stops hiring must still
            # show up as closures eventually, not be skipped forever).
            # A feed already flagged as erroring that now returns a clean empty board is
            # trusted at once, so a 404-then-empty recovery clears the outage banner.
            streak = int(prev_state.get("empty_polls", 0)) + 1
            if streak < EMPTY_CONFIRM_POLLS:
                prev_state["empty_polls"] = streak
                state_path.write_text(json.dumps(prev_state, indent=1, ensure_ascii=False) + "\n",
                                      encoding="utf-8")
                print(f"  {slug}: feed returned 0 listed jobs while {len(prev_jobs)} were known "
                      f"(empty poll {streak}/{EMPTY_CONFIRM_POLLS}); keeping previous state",
                      file=sys.stderr)
                return {"slug": slug, "skipped": True, "locations": [j["location"] for j in prev_jobs]}
            print(f"  {slug}: feed empty for {streak} polls in a row; accepting it, closing "
                  f"{len(prev_jobs)} roles", file=sys.stderr)
        closes_by_lineage, closes_by_id, seed = load_history(events_path)
        events = diff_events(slug, ats, prev_jobs, cur_jobs, closes_by_lineage, closes_by_id, seed, now)
    else:
        # First run: seed the log. These roles were not observed opening today,
        # so they get their own type; date is observation time, published_at
        # carries the real feed timestamp.
        events = [make_event("initialized", slug, ats, job, now_iso) for job in cur_jobs]

    events.sort(key=lambda e: (e["type"] != "closed", e["published_at"], e["title"]))

    # Rewrite the snapshot when the jobs changed, or to clear a prior feed_error / empty-poll
    # counter. (Otherwise a no-op poll would bump fetched_at for nothing.)
    if prev_jobs is None or cur_jobs != prev_jobs or had_error or had_flags:
        state = {
            "company": slug,
            "source": ats,
            "board": board,
            "fetched_at": now_iso,
            "job_count": len(cur_jobs),
            "jobs": cur_jobs,
        }
        state_path.write_text(json.dumps(state, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")

    if events:
        with events_path.open("a", encoding="utf-8") as f:
            for ev in events:
                f.write(json.dumps(ev, ensure_ascii=False) + "\n")

    counts = {}
    for ev in events:
        counts[ev["type"]] = counts.get(ev["type"], 0) + 1
    print(f"  {slug}: {len(cur_jobs)} listed jobs; events: {counts or 'none'}")
    return {"slug": slug, "job_count": len(cur_jobs), "events": counts,
            "locations": [j["location"] for j in cur_jobs]}


def geocode_new_locations(locations) -> None:
    """Resolve any not-yet-cached location to lat/lon via Nominatim, once, and commit it.

    The dashboard reads only this committed cache and never geocodes client-side.
    Usually a no-op: real requests happen only when a genuinely new location appears.
    """
    cache = {"locations": {}}
    if GEOCACHE_PATH.exists():
        cache = json.loads(GEOCACHE_PATH.read_text(encoding="utf-8"))
    locs = cache.setdefault("locations", {})

    # macro-regions / non-places Nominatim would mis-resolve to a random point
    NON_PLACES = {"emea", "apac", "amer", "amers", "namer", "na", "latam", "europe",
                  "global", "worldwide", "anywhere", "remote", "international"}

    def anchor(raw: str) -> str:
        # Drop "(Remote)"-style modes, then strip 'remote' and macro-region tokens,
        # leaving the geographic part to geocode: "Canada, Remote" -> "Canada".
        s = re.sub(r"\s*\([^)]*\)\s*", " ", raw)
        parts = [p.strip() for p in re.split(r"[,/]", s) if p.strip()]
        return ", ".join(p for p in parts if p.lower() not in NON_PLACES)

    changed = False
    for loc in sorted({(l or "").strip() for l in locations}):
        key = loc.lower()
        if not key or key in locs:
            continue
        is_remote = re.search(r"\bremote\b", key) is not None
        geo = anchor(loc)
        if not geo:                         # bare/macro remote ("APAC, Remote") -> no map point
            locs[key] = None
            changed = True
            print(f"  geocoded {loc!r} -> None (remote, no fixed place)")
            continue
        try:
            url = "https://nominatim.openstreetmap.org/search?" + urlencode(
                {"q": geo, "format": "json", "limit": 1})
            data = http_get_json(url)
            if data:
                entry = {"lat": float(data[0]["lat"]), "lon": float(data[0]["lon"]),
                         # remote roles anchor to a region — keep that region as the label
                         "label": geo if is_remote else data[0].get("display_name", loc).split(",")[0]}
                if is_remote:
                    entry["remote"] = True
                locs[key] = entry
            else:
                locs[key] = None            # cache the miss so we don't re-query forever
            changed = True
            print(f"  geocoded {loc!r} -> {locs[key]}")
            time.sleep(1.1)                 # Nominatim asks for <= 1 req/sec
        except Exception as exc:            # network hiccup: leave uncached, retry next run
            print(f"  geocode failed for {loc!r}: {exc}", file=sys.stderr)

    if changed:
        GEOCACHE_PATH.write_text(json.dumps(cache, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


def write_company_index(companies: list[dict], polled_at: str) -> None:
    # Company entries pass through as-is so the dashboard sees name/website/facts.
    # polled_at is the bot's run time; it changes every run, so this intentionally produces a small
    # heartbeat commit each poll. That is what lets the dashboard show the scraper is alive (and that
    # each ATS was reached) even on a run where no job data changed.
    DATA_DIR.mkdir(exist_ok=True)
    path = DATA_DIR / "index.json"
    new = json.dumps({"polled_at": polled_at, "companies": companies}, indent=1, ensure_ascii=False) + "\n"
    path.write_text(new, encoding="utf-8")


def main() -> int:
    import yaml   # deferred so helper scripts can import this module without PyYAML
    now = datetime.now(timezone.utc)
    companies = yaml.safe_load((ROOT / "companies.yaml").read_text(encoding="utf-8")) or []
    print(f"RepostWatch poll @ {now.isoformat(timespec='seconds')} — {len(companies)} company(ies)")

    failures = []
    outages = []
    all_locations = []
    for cfg in companies:
        try:
            result = run_company(cfg, now)
            all_locations.extend(result.get("locations", []))
            if result.get("feed_error"):   # handled outage: flagged on the dashboard, not a run failure
                outages.append(f"{result['slug']} ({result['feed_error']})")
        except Exception as exc:  # an unexpected error (our bug) — fail the run so we notice
            failures.append(f"{cfg.get('slug', '?')}: {exc}")
            print(f"  {cfg.get('slug', '?')}: FAILED — {exc}", file=sys.stderr)

    geocode_new_locations(all_locations)   # one pass over the shared cache for the whole poll
    write_company_index(companies, now.isoformat(timespec="seconds"))

    if outages:
        print(f"{len(outages)} feed(s) unavailable, flagged on dashboard: {', '.join(outages)}",
              file=sys.stderr)
    if failures:
        print(f"{len(failures)} company poll(s) failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
