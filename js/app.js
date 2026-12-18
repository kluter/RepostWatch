/* ============================================================
   RepostWatch – app.js
   Loads committed data files, routes between companies (#slug),
   renders the hero (tiles + map), charts, severity, and the event log.
   ============================================================ */
"use strict";

(() => {

    const CSS = getComputedStyle(document.documentElement);
    const tok = name => CSS.getPropertyValue(name).trim();
    const C = {
        blue: tok("--s-blue"), blueRing: tok("--s-blue-ring"), aqua: tok("--s-aqua"), yellow: tok("--s-yellow"),
        red: tok("--s-red"), gray: tok("--s-gray"), violet: tok("--s-violet"),
    };

    // ---- tiny DOM helpers (textContent only — data is untrusted) ----
    function h(tag, attrs = {}, ...children) {
        const n = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (v == null || v === false) continue;               // skip absent/false attrs
            if (k === "class") n.className = v;
            else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v === true ? "" : v);          // v===true -> boolean attr
        }
        for (const c of children.flat()) {
            if (c == null) continue;
            n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
        }
        return n;
    }
    const fmtDate = iso => iso ? iso.slice(0, 10) : "";
    // "7 Jul 2026", for prose
    const fmtLong = iso => { const d = new Date(iso); return isNaN(d) ? "" : `${d.getUTCDate()} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

    // Time zone. Our own timestamps (poll time, observed, closed, history) render in the viewer's
    // LOCAL zone by default, toggleable to UTC and remembered. Feed publish times are left in the
    // feed's own zone (fmtPublished) with the offset shown, so that one never silently shifts.
    // storage can throw (blocked site data, some private modes); the zone choice is a convenience only
    const store = {
        get: k => { try { return localStorage.getItem(k); } catch { return null; } },
        set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* not remembered, still works */ } },
    };
    let tzMode = store.get("rw-tz") === "utc" ? "utc" : "local";
    let _fmtCache = {};
    const _fmter = () => (_fmtCache[tzMode] ||= new Intl.DateTimeFormat("en-GB", {
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
        hour12: false, ...(tzMode === "utc" ? { timeZone: "UTC" } : {}),
    }));
    const fmtStamp = iso => {                          // our timestamp -> "YYYY-MM-DD HH:MM" in the active zone
        if (!iso) return "";
        const d = new Date(iso);
        if (isNaN(d)) return "";
        const p = {};                                  // one formatToParts per stamp (it is the slow part)
        for (const x of _fmter().formatToParts(d)) p[x.type] = x.value;
        // some engines render midnight as hour "24" under hour12: false; it is 00 of the same day
        return `${p.year}-${p.month}-${p.day} ${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
    };
    const zoneLabel = () => {
        if (tzMode === "utc") return "UTC";
        const p = new Intl.DateTimeFormat("en-GB", { timeZoneName: "short" }).formatToParts(new Date());
        return (p.find(x => x.type === "timeZoneName") || {}).value || "local";
    };
    const fmtPublished = iso => {                      // feed time: keep its wall-clock, append its offset
        if (!iso) return "";
        const local = iso.slice(0, 16).replace("T", " ");
        const m = iso.match(/(Z|[+-]\d{2}:\d{2})$/);
        let off = "UTC";
        if (m && m[1] !== "Z" && m[1] !== "+00:00") {
            const s = m[1], mm = s.slice(4, 6);
            off = `UTC${s[0]}${parseInt(s.slice(1, 3), 10)}${mm !== "00" ? ":" + mm : ""}`;
        }
        return `${local} ${off}`;
    };

    // ---- data ----
    let companies = [];
    let cache = {};        // slug -> {state, events}
    let geocache = { locations: {} };
    let polledAt = null;   // bot's last run time (index.json polled_at) — proves the scraper is live
    // the company page's roles section: one table, three views, shared filters
    let roleView = "open";    // "open" | "reposted" | "closed"
    let logQuery = "";
    let logSev = new Set();   // active severity filters (empty = show all)
    let logPage = 0;          // current page
    let logSize = 10;         // rows per page; toggles 10 <-> 25
    let logOpen = new Set();   // rows whose history is expanded inline (job ids, role keys, close events)
    let asOf = null;          // the page's clock: null = today, or {from, to} UTC day numbers picked on the timeline
    let onlyChanged = false;  // with a picked day: only rows that changed then
    // rows are a fixed height (see .log-table tbody td in the CSS) so every page is the same
    // height and the Prev/Next pager never moves — and no scrollbar. This reserves a full
    // page of height via min-height, so a short last page doesn't pull the pager up.
    const ROW_H = 32, HEAD_H = 30;                       // must match the CSS row / header height
    const bodyHeight = n => `${HEAD_H + n * ROW_H}px`;
    const defaultSort = () => ({ col: 6, dir: -1 });   // 6 = Published, newest first
    let logSort = defaultSort();
    const resetLogState = () => {
        roleView = "open"; logQuery = ""; logSev = new Set(); logPage = 0; logSize = 10; logOpen = new Set(); logSort = defaultSort();
        asOf = null; onlyChanged = false;
    };
    const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;

    // fetch that rejects on a non-2xx status, so a missing file reads "HTTP 404" instead of a JSON parse error
    const fetchOk = url => fetch(url).then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
        return r;
    });

    async function loadCompany(slug) {
        if (cache[slug]) return cache[slug];
        const [state, evText] = await Promise.all([
            fetchOk(`data/${slug}/current_state.json`).then(r => r.json()),
            fetchOk(`data/${slug}/events.jsonl`).then(r => r.text()),
        ]);
        const events = normalizeEvents(evText.split("\n").filter(Boolean).map(l => JSON.parse(l)));
        return (cache[slug] = { state, events });
    }

    // ---- derived series ----
    function monthKey(iso) { return iso.slice(0, 7); }
    // the last (up to) 12 calendar months up to the newest key, gaps filled. Walks back from
    // the newest month, so a roster that also holds a years-old posting (Kpler lists one from
    // 2019) still shows the recent months rather than the first ones after the oldest.
    function monthRange(jobs) {
        const keys = jobs.map(j => monthKey(j.published_at || "")).filter(k => /^\d{4}-\d{2}$/.test(k)).sort();
        if (!keys.length) return [];
        const first = keys[0], out = [];
        let [y, m] = keys[keys.length - 1].split("-").map(Number);
        while (out.length < 12) {
            const k = `${y}-${String(m).padStart(2, "0")}`;
            out.push(k);
            if (k <= first) break;
            if (--m < 1) { m = 12; y--; }
        }
        return out.reverse();
    }
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const monthLabel = k => MONTHS[Number(k.slice(5, 7)) - 1];
    const monthTitle = k => `${MONTHS[Number(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}`;

    function countBy(list, keyFn, topN) {
        const m = new Map();
        for (const it of list) {
            const k = keyFn(it) || "(none)";
            m.set(k, (m.get(k) || 0) + 1);
        }
        let rows = [...m.entries()].map(([label, value]) => ({ label, value }))
            .sort((a, b) => b.value - a.value);
        if (topN && rows.length > topN) {
            const rest = rows.slice(topN - 1).reduce((a, r) => a + r.value, 0);
            rows = rows.slice(0, topN - 1).concat({ label: "Other", value: rest });
        }
        return rows;
    }

    function weekStart(iso) {
        const d = new Date(iso.slice(0, 10) + "T00:00:00Z");
        const dow = (d.getUTCDay() + 6) % 7;             // Monday = 0
        d.setUTCDate(d.getUTCDate() - dow);
        return d.toISOString().slice(0, 10);
    }

    function openOverTime(events) {
        const deltaByDay = new Map();
        for (const ev of events) {
            const day = fmtDate(ev.date);
            // a relist / new-id repost is a listing that (re)appeared, offsetting its own close;
            // a published_at refresh or an edit keeps the same listing, so it's net zero.
            const d = ev.type === "closed" ? -1
                : (ev.type === "opened" || ev.type === "initialized") ? 1
                : (ev.type === "republished" && ev.mechanism !== "published_at_changed") ? 1 : 0;
            if (d) deltaByDay.set(day, (deltaByDay.get(day) || 0) + d);
        }
        let acc = 0;
        return [...deltaByDay.entries()].sort()
            .map(([day, d]) => ({ t: new Date(day + "T00:00:00Z"), v: (acc += d) }));
    }

    // ---- render blocks ----
    // a figure: big serif number, small-caps label, a mono footnote. `accent` sets the number in
    // the repost accent blue (used for the repost count, the metric the whole site is about).
    function tile(value, label, sub, accent, help) {
        return h("div", { class: "tile" + (accent ? " accent" : ""), title: help || "" },
            h("div", { class: "value" }, String(value)),
            h("div", { class: "label" }, label),
            sub ? h("div", { class: "sub" }, sub) : null);
    }

    function card(title, caption, render) {
        const plot = h("div", { class: "plot" });
        const hint = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        hint.setAttribute("viewBox", "0 0 24 24");
        hint.setAttribute("class", "expand-hint");
        hint.innerHTML = '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>';
        const c = h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h3", {}, title), hint),
            h("p", { class: "caption" }, caption),
            plot);
        c._render = () => render(plot);
        c.addEventListener("click", () => {
            const expanding = !c.classList.contains("expanded");
            // one expanded card per row; clicking the expanded one collapses back to equal
            for (const sib of c.parentElement.children) sib.classList.remove("expanded");
            if (expanding) c.classList.add("expanded");
            for (const sib of c.parentElement.children) sib._render && sib._render();
        });
        render(plot);
        return c;
    }

    // pill label: the event type by default (its class picks the color), or any class + label
    function chip(cls, label = cls) { return h("span", { class: `chip ${cls}` }, label); }

    const CHANGE_TYPES = ["opened", "closed", "republished", "edited"];   // observed changes (excludes the initial import)
    const LIFECYCLE_TYPES = [...CHANGE_TYPES, "initialized"];   // events about a posting (not manual notes)
    const PUBLISH_TYPES = new Set(["opened", "initialized", "republished"]);   // a role put up (again)
    const SEV = ["fresh", "aging", "stale", "flagged"];
    const SEV_RULES = {
        fresh: "under 45 days, no reposts",
        aging: "1 repost or 45+ days",
        stale: "2 reposts or 90+ days",
        flagged: "3+ reposts or 120+ days",
    };
    const sevByDays = (days, reposts) => {
        if (reposts >= 3 || days >= 120) return "flagged";
        if (reposts >= 2 || days >= 90) return "stale";
        if (reposts >= 1 || days >= 45) return "aging";
        return "fresh";
    };
    const DAY_MS = 86400e3;
    // whole days from an ISO timestamp to `until` (default now); 0 when the timestamp is missing
    const ageDays = (iso, until = Date.now()) => iso ? Math.floor((until - Date.parse(iso)) / DAY_MS) : 0;
    // { fresh: n, aging: n, stale: n, flagged: n } in one pass over the list
    const tallySev = (list, sevOf) => {
        const counts = Object.fromEntries(SEV.map(s => [s, 0]));
        for (const x of list) counts[sevOf(x)]++;
        return counts;
    };
    // severity strip, also a filter: toggle a pill to constrain the table under it
    function severityLegend(counts, activeSet, onToggle) {
        return h("div", { class: "log-legend", title: "Repost severity: click to filter the table (several at once)" },
            h("div", { class: "log-legend-pills" },
                SEV.map(s => {
                    const pill = h("div", {
                        class: `sev-pill${activeSet.has(s) ? " active" : ""}`,
                        title: `Filter to ${s}`,
                        onclick: () => {
                            activeSet.has(s) ? activeSet.delete(s) : activeSet.add(s);
                            pill.classList.toggle("active", activeSet.has(s));
                            onToggle();
                        },
                    }, h("b", {}, String(counts[s] || 0)),
                        h("div", {}, chip(`sev-${s}`, s), h("div", { class: "sev-rule" }, SEV_RULES[s])));
                    return pill;
                })));
    }

    // only http(s) links become clickable — a feed's URL is untrusted, so never let a
    // javascript:/data: scheme through into an href.
    const safeUrl = u => /^https?:\/\//i.test(u || "") ? u : null;

    function jobLink(ev) {
        const url = safeUrl(ev.url);
        return url
            ? h("a", { href: url, rel: "noopener", target: "_blank" }, ev.title)
            : document.createTextNode(ev.title || "");
    }

    const SEV_RANK = { fresh: 1, aging: 2, stale: 3, flagged: 4 };
    const LL_W = 160, LL_H = 16;   // lifeline size (see lifeline())
    // open-roles roster columns; a row is { j: current job, ev: its latest event, sev, history, prior, ghost }
    const LOG_COLS = [
        { label: "Observed",  w: 140, val: r => r.ev.date || "",                  defDir: -1 },
        { label: "Type",      w: 104, val: r => r.ev.kind || r.ev.type,           defDir: 1 },
        { label: "Title",     w: 0,   val: r => (r.j.title || "").toLowerCase(),  defDir: 1 },
        { label: "Location",  w: 140, val: r => r.j.location || "",               defDir: 1 },
        { label: "Lifeline",  w: LL_W + 20, val: r => r.role.publishes || 0,  defDir: -1,
            help: "the role's whole life since tracking began; click to sort by times posted" },
        { label: "Severity",  w: 104,  val: r => SEV_RANK[r.sev] || 0,             defDir: -1 },
        { label: "Published", w: 116, val: r => r.j.published_at || "",          defDir: -1 },
        { label: "ATS id",    w: 96,  val: r => r.j.job_id || "",                 defDir: 1 },
    ];

    // Renders an already-sorted, already-paged list of roster rows. Sorting and paging live in
    // refreshRoles so a header click stays local (no full re-render). Title, location and link come
    // from the CURRENT feed snapshot (postings get relabelled in place), the type and observed
    // time from the posting's latest event. A posting with more than one event gets a caret
    // that expands its history inline.
    // `extra.lifelineCell(role)` draws the lifeline cell; `extra.marks(history)` picks history lines to highlight
    function logTable(rows, onSort, onToggle, heightPx, extra) {
        const head = LOG_COLS.map((c, i) => h("th", {
            class: "sortable", title: c.help || null,
            onclick: () => onSort(i),
        }, c.label, logSort.col === i ? h("span", { class: "sort-arrow" }, logSort.dir === 1 ? "▲" : "▼") : null));
        const body = [];
        for (const { j, ev, sev, history, prior, ghost, role, changed } of rows) {
            const expandable = (history || []).length > 1;
            const open = expandable && logOpen.has(j.job_id);
            const toggle = expandable
                ? rowToggle(open, `Show history (${history.length} events)`, () => onToggle(j.job_id))
                : h("span", { class: "row-toggle-gap" });
            body.push(h("tr", { class: (expandable ? "has-history" : "") + (changed ? " in-win" : "") },
                h("td", { class: "dt" }, fmtStamp(ev.date)),
                h("td", {}, eventChip(ev)),
                h("td", { class: "wrap", title: [j.title, ...prior.map(l => `was: ${l}`)].join("\n") },
                    toggle,
                    prior.length ? h("span", { class: "relabel", title: prior.map(l => `was: ${l}`).join("\n") }, "✎") : null,
                    ghost ? h("span", { class: "chip ghost", title: `listed ${GHOST_DAYS}+ days, never closed or reposted` }, "ghost") : null,
                    jobLink(j)),
                h("td", { title: j.location || "" }, j.location || ""),
                extra.lifelineCell(role),
                h("td", {}, sev ? chip(`sev-${sev}`, sev) : ""),
                h("td", { class: "dt", title: `published ${fmtPublished(j.published_at)}` }, fmtDate(j.published_at)),
                atsIdCell(j.job_id)));
            if (open) body.push(historyRow(LOG_COLS.length, history, false, labelOf(j), null, extra.marks(history)));   // one posting: its id is the row's
        }
        return fixedTable(LOG_COLS, head, body, heightPx);
    }

    // ---- shared table / paging pieces (roles section, coming and going) ----
    const atsIdCell = id => h("td", { class: "ats-id", title: id || "" }, id || "");

    function rowToggle(open, showTitle, onToggle) {
        return h("button", {
            class: "row-toggle" + (open ? " open" : ""),
            title: open ? "Hide history" : showTitle,
            "aria-label": "Toggle history",
            onclick: e => { e.stopPropagation(); onToggle(); },
        }, "▸");
    }

    // a posting's or role's history: one line per event (date, type, what it said or changed,
    // optionally its ATS id). The label is shown when it differs from the current one, so the
    // history doubles as the posting's label history. `mark` (a Set of events) highlights some.
    // `live` (a Set of ATS ids in the feed right now) tags each live id once, on its newest
    // line, so a role with two copies up at once reads that way (hist is newest first).
    // a rename nobody saw happen: the posting carries a new title or location from this line on,
    // with no `edited` event in between (feeds relabel in place, and edits are only logged since
    // 15 Dec 2026). The change is spelled out on the first line that shows it, common words
    // trimmed: "title …Berlin → …Germany · location Berlin → Munich".
    function trimCommon(a, b) {
        let p = 0;
        while (p < a.length && p < b.length && a[p] === b[p]) p++;
        p = a.lastIndexOf(" ", p) + 1;                     // back to a word boundary
        return p > 8 ? [`…${a.slice(p)}`, `…${b.slice(p)}`] : [a, b];
    }
    function renameNote(hv, older) {
        if (!older || hv.type === "edited") return "";
        const parts = [];
        for (const f of ["title", "location"]) {
            const a = (older[f] || "").replace(/\s+/g, " ").trim(), b = (hv[f] || "").replace(/\s+/g, " ").trim();   // spacing alone is no rename
            if (a === b || !a || !b) continue;
            const [x, y] = f === "title" ? trimCommon(a, b) : [a, b];
            parts.push(`${f} ${x} → ${y}`);
        }
        return parts.length ? `renamed: ${parts.join(" · ")}` : "";
    }
    const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
    function historyList(hist, withId, currentLabel, mark, live) {
        // the next older line of the same posting (same ATS id), for spotting a rename in place
        const olderOf = i => hist.slice(i + 1).find(o => o.type !== "noted_manual" && labelOf(o) && o.job_id === hist[i].job_id);
        const renames = hist.map((hv, i) => hv.type === "noted_manual" ? "" : renameNote(hv, olderOf(i)));
        const note = (hv, i) => hv.type === "edited" ? editSummary(hv)
            : renames[i] ? renames[i]
            : hv.type === "noted_manual" ? `first seen ${hv.first_seen} (${hv.source})`
            : labelOf(hv) && labelOf(hv) !== currentLabel ? `as “${labelOf(hv)}”` : "";
        const seen = new Set();
        const liveCount = live ? new Set(hist.map(hv => hv.job_id).filter(id => id && live.has(id))).size : 0;
        const liveTag = hv => {
            if (!live || !hv.job_id || !live.has(hv.job_id) || seen.has(hv.job_id)) return null;
            seen.add(hv.job_id);
            return h("span", { class: "live-tag", title: liveCount > 1
                ? `in the feed right now, one of ${liveCount} copies of this role up at once` : "in the feed right now" }, "open now");
        };
        // an id repeated from the line above is dimmed, so the eye catches where the id changes
        return h("ol", { class: "log-history" }, hist.map((hv, i) =>
            h("li", { class: mark && mark.has(hv) ? "is-mark" : "" },
                h("span", { class: "dt log-history-date" }, fmtStamp(hv.date)),
                h("span", { class: "log-history-no", title: hv.pubNo ? `put up for the ${ordinal(hv.pubNo)} time` : "" },
                    hv.pubNo ? `#${hv.pubNo}` : ""),
                eventChip(hv),
                h("span", { class: "log-history-note" + (renames[i] ? " renamed" : ""),
                    title: renames[i] ? `renamed in place some time after the posting's line below (no edit was logged then):\n${labelOf(olderOf(i))}\n→ ${labelOf(hv)}` : note(hv, i) }, note(hv, i)),
                withId ? h("span", { class: "log-history-id" + (i && hist[i - 1].job_id === hv.job_id ? " same" : ""),
                    title: hv.job_id || "" }, liveTag(hv), hv.job_id || "") : h("span"))));
    }
    // the same, as an expanded row under a table row
    function historyRow(colspan, hist, withId, currentLabel, live, mark) {
        return h("tr", { class: "log-detail-row" }, h("td", { colspan }, historyList(hist, withId, currentLabel, mark, live)));
    }

    // fixed-layout table; cols carry pixel widths (w: 0 = flexible). minHeight reserves a full
    // page so a short last page doesn't pull the pager up.
    function fixedTable(cols, headCells, bodyRows, minHeight) {
        return h("div", { class: "tablewrap", style: minHeight ? `min-height:${minHeight}` : "" },
            h("table", { class: "log-table" },
                h("colgroup", {}, cols.map(c => h("col", c.w ? { style: `width:${c.w}px` } : {}))),
                h("thead", {}, h("tr", {}, headCells)),
                h("tbody", {}, bodyRows)));
    }
    const plainHead = cols => cols.map(c => h("th", {}, c.label));

    // clamp a page index into range and slice that page out of the list
    function pageOf(list, page, size) {
        const pages = Math.max(1, Math.ceil(list.length / size));
        page = Math.min(Math.max(page, 0), pages - 1);
        return { page, pages, shown: list.slice(page * size, page * size + size) };
    }

    // Prev / "a–b of n" / Next, or null when everything fits on one page
    function pager(page, pages, size, total, onPage) {
        if (pages < 2) return null;
        return h("div", { class: "log-pager" },
            h("button", { class: "mini-btn", disabled: page === 0, onclick: () => onPage(page - 1) }, "‹ Prev"),
            h("span", { class: "log-pageinfo" }, `${page * size + 1}–${Math.min(total, (page + 1) * size)} of ${total}`),
            h("button", { class: "mini-btn", disabled: page >= pages - 1, onclick: () => onPage(page + 1) }, "Next ›"));
    }

    // "Show 25" / "Show 10", offered once the list outgrows a 10-row page
    function sizeToggle(size, total, onSize) {
        return total > 10
            ? h("button", { class: "mini-btn", onclick: () => onSize(size === 10 ? 25 : 10) }, size === 10 ? "Show 25" : "Show 10")
            : null;
    }
    const present = list => list.filter(Boolean);

    // =====================================================================================
    // ANALYSIS: one pass per company, shared by the company page, the overview and the
    // league table, so every view agrees on identity, ages and repost counts.
    // =====================================================================================

    // How a repost happened. All three are reposts (HR touched the posting); the kind
    // only says how.
    const REPOST_KINDS = {
        relisted: "unlisted, then reposted under the same ATS id",
        refreshed: "publish date refreshed while it stayed listed",
        "new id": "closed, then posted again under a new ATS id",
    };
    const MIN_DAY = (a, b) => (!a ? b : !b ? a : a < b ? a : b);   // ISO strings compare as dates
    const median = xs => {
        if (!xs.length) return null;
        const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    const GHOST_DAYS = 120;   // listed this long without ever closing or being reposted

    // Display-only normalisation; the log on disk is append-only and never rewritten.
    //  - order by observation time (a union merge or a backdated manual line can land out of order)
    //  - an older poller filed a posting that came back >60 days after closing as `initialized`
    //    (a baseline straggler). We watched it close and return, so it is a repost.
    //  - tag each repost with its kind (relisted / refreshed / new id). Until 2026-12-15 the
    //    poller also filed a posting that came back under its OWN id as `new_job_id`; an earlier
    //    close of that same id marks those, so they read as relisted.
    function normalizeEvents(events) {
        events.sort((a, b) => (Date.parse(a.date) || 0) - (Date.parse(b.date) || 0));   // stable
        const closedIds = new Set();
        for (const e of events) {
            if (e.type === "closed") { if (e.job_id) closedIds.add(e.job_id); continue; }
            if (e.type === "initialized" && e.job_id && closedIds.has(e.job_id)) {
                e.type = "republished"; e.mechanism = "same_job_id"; e.reclassified = true;
            }
            if (e.type === "republished")
                e.kind = e.mechanism === "published_at_changed" ? "refreshed"
                    : e.mechanism === "same_job_id" || closedIds.has(e.job_id) ? "relisted" : "new id";
        }
        return events;
    }

    // A role is everything connected by a shared ATS id or a shared title+location: a posting
    // keeps its identity through in-place relabels (same id, new label) and through reposts
    // under a fresh id (same label, new id). Union-find over "id:" and "lk:" nodes.
    function roleIndex(events, jobs) {
        const parent = new Map();
        const find = x => {
            if (!parent.has(x)) parent.set(x, x);
            while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
            return x;
        };
        const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
        const link = (id, lk) => {
            if (id && lk) union(`id:${id}`, `lk:${lk}`);
            else if (id) find(`id:${id}`);
            else if (lk) find(`lk:${lk}`);
        };
        for (const e of events) {
            if (e.type === "headcount_manual") continue;
            link(e.job_id, e.lineage_key);
            if (e.previous_lineage_key) link(e.job_id, e.previous_lineage_key);
        }
        for (const j of jobs) link(j.job_id, j.lineage_key);
        return {
            ofEvent: e => e.job_id ? find(`id:${e.job_id}`) : find(`lk:${e.lineage_key || ""}`),
            ofId: id => find(`id:${id}`),
        };
    }

    // Workable (and maybe others) fill department with the company's own name when HR never
    // set one ("Capella" at Capella Space). That says nothing, so treat it as no department.
    const squash = s => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    function deptOf(cfg, j) {
        const d = squash(j.department);
        if (!d) return "";
        const names = [cfg.slug, cfg.name, cfg.board].map(squash).filter(Boolean);
        return names.some(n => n === d || n.startsWith(d)) ? "" : j.department;
    }
    // hybrid binds you to an office: only a fully remote role counts (older snapshots carry
    // Ashby's isRemote, which is true for hybrid, so prefer the workplace type when present)
    const isRemote = j => j.workplace_type ? j.workplace_type === "Remote" : !!j.is_remote;
    const isHybrid = j => j.workplace_type === "Hybrid";
    const labelOf = e => [e.title, e.location].filter(Boolean).join(" · ");

    function analyze(cfg, state, events) {
        const jobs = state.jobs || [];
        const now = Date.now();
        const idx = roleIndex(events, jobs);
        const roles = new Map();     // role key -> aggregate
        const postings = new Map();  // job_id   -> aggregate
        const getRole = k => {
            let r = roles.get(k);
            if (!r) roles.set(k, r = { key: k, reposts: 0, repostEvents: [], kinds: {}, first: "", last: "",
                title: "", location: "", job_id: "", noted: "", events: [], lastDate: "" });
            return r;
        };
        const getPosting = id => {
            let p = postings.get(id);
            if (!p) postings.set(id, p = { id, events: [], firstPub: "", viaNewId: false, closes: 0, labels: [] });
            return p;
        };
        for (const e of events) {
            if (e.type === "headcount_manual") continue;
            const r = getRole(idx.ofEvent(e));
            r.events.push(e);
            // a hand note is written whenever someone gets to it, so it says nothing about when
            // the role was last seen in the feed (lastDate ends a closed role's lifespan)
            if (e.type === "noted_manual") { r.noted = MIN_DAY(r.noted, e.first_seen); continue; }
            if (e.date > r.lastDate) r.lastDate = e.date;
            if (e.type !== "closed") {
                const p = e.published_at || e.date;
                r.first = MIN_DAY(r.first, p);
                if (p >= r.last) { r.last = p; r.title = e.title; r.location = e.location; r.job_id = e.job_id; }
            }
            if (e.type === "republished") {
                r.reposts++; r.repostEvents.push(e); r.kinds[e.kind] = (r.kinds[e.kind] || 0) + 1;
            }
            if (!e.job_id) continue;
            const p = getPosting(e.job_id);
            p.events.push(e);
            p.firstPub = MIN_DAY(p.firstPub, e.published_at || "");
            if (e.type === "closed") p.closes++;
            if (e.type === "republished" && e.kind === "new id") p.viaNewId = true;
            const lab = labelOf(e);
            if (lab && !p.labels.includes(lab)) p.labels.push(lab);
        }
        const openRoleKeys = new Set();
        for (const j of jobs) {
            const p = getPosting(j.job_id);
            p.firstPub = MIN_DAY(p.firstPub, j.published_at || "");
            const k = idx.ofId(j.job_id);
            openRoleKeys.add(k);
            const r = getRole(k);
            // the open posting's current label names the role
            r.title = j.title; r.location = j.location; r.job_id = j.job_id;
        }
        // newest first; within one poll the log's own order is kept reversed too, so a close
        // and the repost that replaced it read "republished" above "closed"
        const newestFirst = list => list.sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).reverse();
        for (const p of postings.values()) newestFirst(p.events);
        for (const r of roles.values()) {
            newestFirst(r.events);
            // every time the role was put up (opened, already up when tracking began, or any
            // repost) gets its number, oldest #1. ×N shows the last number, so the counter
            // always matches the numbered lines of the history. Closes and edits get none.
            // This counts a role back after 60+ days too: put up again, though not a repost.
            r.publishes = 0;
            for (let i = r.events.length - 1; i >= 0; i--)
                if (PUBLISH_TYPES.has(r.events[i].type)) r.events[i].pubNo = ++r.publishes;
        }

        const roleOfId = id => roles.get(idx.ofId(id)) || getRole(idx.ofId(id));
        // When a posting really started. Its own earliest publish date; a posting that came
        // back under a new id inherits its role's first sighting (a repost is the same role, so
        // the clock does not restart); a hand-noted first sighting extends it further back.
        const postingStart = id => {
            const p = postings.get(id), r = roleOfId(id);
            let s = p ? p.firstPub : "";
            if (p && p.viaNewId) s = MIN_DAY(s, r.first);
            return MIN_DAY(s, r.noted);
        };
        const daysListed = ev => (ev.date ? Math.max(0, ageDays(postingStart(ev.job_id) || ev.published_at, Date.parse(ev.date))) : 0);
        const repostsOfId = id => roleOfId(id).reposts;
        // reposts the role had strictly before `date`: what a closed row's severity is judged on,
        // so a repost that came after the close (or in the same poll, as its successor) is not
        // counted against it
        const repostsBefore = (id, date) => roleOfId(id).repostEvents.filter(e => Date.parse(e.date) < Date.parse(date)).length;
        const jobAge = j => ageDays(postingStart(j.job_id) || j.published_at, now);
        const jobSev = j => sevByDays(jobAge(j), repostsOfId(j.job_id));
        const isGhost = j => {
            const p = postings.get(j.job_id);
            return jobAge(j) >= GHOST_DAYS && repostsOfId(j.job_id) === 0 && !(p && p.closes);
        };
        // cadence: median days between consecutive publishes of a role (first sighting, then
        // each repost). Only meaningful from two reposts on.
        const cadence = r => {
            if (r.reposts < 2) return null;
            const ts = [r.first, ...r.repostEvents.map(e => e.date)].map(Date.parse).filter(Number.isFinite).sort((a, b) => a - b);
            const gaps = ts.slice(1).map((t, i) => (t - ts[i]) / DAY_MS);
            const m = median(gaps);
            return m == null ? null : Math.max(1, Math.round(m));
        };

        // ---- momentum: what came into the feed vs what left it ----
        const arrives = e => e.type === "opened"
            || (e.type === "republished" && e.kind !== "refreshed");   // back in the feed
        const within = (e, days) => now - Date.parse(e.date) <= days * DAY_MS;
        const lifecycle = events.filter(e => ["opened", "closed", "republished", "initialized"].includes(e.type));
        const seed = lifecycle.length ? lifecycle[0].date : null;
        const in30 = lifecycle.filter(e => within(e, 30)), in42 = lifecycle.filter(e => within(e, 42));
        const opened30 = in30.filter(arrives).length, closed30 = in30.filter(e => e.type === "closed").length;
        const opened42 = in42.filter(arrives).length, closed42 = in42.filter(e => e.type === "closed").length;
        const net30 = opened30 - closed30;
        const tracked = seed && now - Date.parse(seed) > 42 * DAY_MS;   // too young to judge otherwise
        const openN = jobs.length;
        const signal = !tracked ? "new"
            : opened42 <= 1 && closed42 >= 3 ? "freeze"
            : net30 <= -Math.max(3, openN * 0.1) ? "shrinking"
            : net30 >= Math.max(3, openN * 0.1) ? "growing"
            : "steady";

        // repost-free flow: a role really left only with its LAST close, when it never came back
        // afterwards (any close followed by a relist or a new-id repost was a repost in progress)
        const finalCloses = new Set();
        for (const [k, r] of roles) {
            if (openRoleKeys.has(k)) continue;
            const back = r.events.filter(e => e.type === "opened" || e.type === "republished" || e.type === "initialized")
                .reduce((m, e) => (e.date > m ? e.date : m), "");
            for (const e of r.events) if (e.type === "closed" && e.date > back) finalCloses.add(e);
        }
        const isFinalClose = e => finalCloses.has(e);

        const sev = tallySev(jobs, jobSev);
        const closes = events.filter(e => e.type === "closed");
        const lastHc = [...events].reverse().find(e => e.type === "headcount_manual") || null;
        return {
            cfg, state, events, jobs, roles, postings, openRoleKeys, roleOfId, postingStart, daysListed,
            repostsOfId, repostsBefore, jobAge, jobSev, isGhost, cadence, arrives, isFinalClose,
            opened30, closed30, net30, signal, sev, seed,
            headcount: lastHc ? lastHc.value : null, lastHc,
            medianClose: median(closes.map(daysListed)),
            reposts90: events.filter(e => e.type === "republished" && within(e, 90)).length,
            // distinct roles behind those reposts: a role reposted three times counts once
            repostRoles90: new Set(events.filter(e => e.type === "republished" && within(e, 90)).map(e => idx.ofEvent(e))).size,
            ghost: jobs.filter(isGhost).length,
        };
    }

    const SIGNALS = {
        freeze: "at most one role came in over 6 weeks while several closed",
        shrinking: "closed clearly more roles than it opened in the last 30 days",
        growing: "opened clearly more roles than it closed in the last 30 days",
        steady: "openings and closures roughly balance over the last 30 days",
        new: "tracked for under 6 weeks, too early to call",
    };
    const signalChip = s => h("span", { class: `chip sig-${s}`, title: SIGNALS[s] }, s === "freeze" ? "hiring freeze?" : s);
    const kindsText = kinds => Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(" · ");

    // ---- map ----
    // Self-drawn SVG map, no tiles, no library: land + borders come from a bundled, simplified
    // Natural Earth file (assets/geo/world.json, public domain), coordinates of the roles from the
    // committed geocache (data/geocache.json). The browser never geocodes and never calls out.
    let worldGeo = null;
    const loadWorld = () => worldGeo ||= fetchOk("assets/geo/world.json").then(r => r.json())
        .catch(() => ({ scale: 10, land: [], borders: [] }));   // no basemap is better than no map
    const SVGNS = "http://www.w3.org/2000/svg";
    const svgEl = (name, attrs, parent) => {
        const n = document.createElementNS(SVGNS, name);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
        if (parent) parent.appendChild(n);
        return n;
    };
    // Web Mercator in radians; latitude clamped so the poles stay finite
    const mercX = lon => lon * Math.PI / 180;
    const mercY = lat => Math.log(Math.tan(Math.PI / 4 + Math.max(-85, Math.min(85, lat)) * Math.PI / 360));

    // Lifeline: a role's whole life on one line, from the start of tracking (t0) to today (t1).
    // Listed periods are bars (one per posting; a gap is time off the feed); a tall accent tick
    // is a repost (relisted / new id), a short accent tick a refreshed date, red a close, violet
    // an in-place edit. Roles listed before tracking began start at the left edge.
    function lifeline(role, t0, t1) {
        const x = t => Math.max(0, Math.min(LL_W, ((t - t0) / (t1 - t0 || 1)) * LL_W));
        const svg = svgEl("svg", { class: "lifeline", viewBox: `0 0 ${LL_W} ${LL_H}`, preserveAspectRatio: "none" });
        svgEl("line", { class: "ll-track", x1: 0, x2: LL_W, y1: LL_H / 2, y2: LL_H / 2 }, svg);
        const asc = [...role.events].reverse();
        const openAt = new Map();      // job_id -> start of its current listed period
        const bars = [], ticks = [];
        for (const e of asc) {
            const t = Date.parse(e.date);
            if (!Number.isFinite(t)) continue;
            const arrives = e.type === "opened" || e.type === "initialized"
                || (e.type === "republished" && e.kind !== "refreshed");
            if (arrives && !openAt.has(e.job_id))
                openAt.set(e.job_id, e.type === "initialized" ? Math.min(t, Date.parse(e.published_at) || t) : t);
            if (e.type === "closed" && openAt.has(e.job_id)) {
                bars.push([openAt.get(e.job_id), t]); openAt.delete(e.job_id);
                ticks.push(["ll-close", t, 4]);
            }
            if (e.type === "republished") ticks.push(e.kind === "refreshed" ? ["ll-refresh", t, 4] : ["ll-repost", t, 7]);
            if (e.type === "edited") ticks.push(["ll-edit", t, 2]);
        }
        for (const s of openAt.values()) bars.push([s, t1]);
        for (const [a, b] of bars)
            svgEl("line", { class: "ll-listed", x1: x(a).toFixed(1), x2: Math.max(x(a) + 1, x(b)).toFixed(1), y1: LL_H / 2, y2: LL_H / 2 }, svg);
        for (const [cls, t, half] of ticks) {
            const cx = x(t);
            if (cls === "ll-repost" || cls === "ll-edit")
                svgEl("rect", { class: cls, x: (cx - 1).toFixed(1), y: LL_H / 2 - half, width: 2, height: half * 2 }, svg);
            else svgEl("line", { class: cls, x1: cx.toFixed(1), x2: cx.toFixed(1), y1: LL_H / 2 - half, y2: LL_H / 2 + half }, svg);
        }
        svgEl("title", {}, svg).textContent =
            `${role.publishes}× posted · listed ${bars.length} time${bars.length === 1 ? "" : "s"} · ${fmtDate(new Date(t0).toISOString())} → ${Date.now() - t1 < DAY_MS ? "today" : fmtDate(new Date(t1 - 1).toISOString())}`;
        return svg;
    }

    // One dot per resolved location, sized by open-role count; remote roles pin to a region
    // centroid and are drawn as dashed rings ("somewhere around here").
    // `frameJobs` (default: the same jobs) are fitted into view too, without dots, so a rewound
    // map keeps today's frame and only widens when a past location needs it
    function setupMap(el, jobs, frameJobs = jobs) {
        const locs = (geocache && geocache.locations) || {};
        const agg = new Map();
        for (const j of jobs) {
            const g = locs[(j.location || "").trim().toLowerCase()];
            if (!g) continue;   // unknown, or deliberately null (e.g. "Remote")
            const ck = `${g.lat.toFixed(3)},${g.lon.toFixed(3)}`;
            const cur = agg.get(ck) || { lat: g.lat, lon: g.lon, label: g.label, count: 0, remote: !!g.remote };
            cur.count++; agg.set(ck, cur);
        }
        const pts = [...agg.values()].sort((a, b) => b.count - a.count);
        const frame = [...pts, ...frameJobs.map(j => locs[(j.location || "").trim().toLowerCase()]).filter(Boolean)];
        el._render = () => loadWorld().then(world => drawMap(el, world, pts, frame));
        el._render();
    }

    function drawMap(el, world, pts, frame = pts) {
        const W = el.clientWidth || 640, H = el.clientHeight || 380;
        // fit the projected bounds of the points (or the inhabited world when there are none),
        // with a minimum span so a one-city company still shows its region
        const lons = frame.length ? frame.map(p => p.lon) : [-150, 170];
        const lats = frame.length ? frame.map(p => p.lat) : [-50, 72];
        let [x0, x1] = [Math.min(...lons), Math.max(...lons)].map(mercX);
        let [y0, y1] = [Math.min(...lats), Math.max(...lats)].map(mercY);
        const MIN = mercX(26);
        if (x1 - x0 < MIN) { const c = (x0 + x1) / 2; x0 = c - MIN / 2; x1 = c + MIN / 2; }
        if (y1 - y0 < MIN * 0.55) { const c = (y0 + y1) / 2; y0 = c - MIN * 0.275; y1 = c + MIN * 0.275; }
        const pad = 0.16;
        const s = Math.min(W * (1 - 2 * pad) / (x1 - x0), H * (1 - 2 * pad) / (y1 - y0));
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        const X = lon => W / 2 + (mercX(lon) - cx) * s;
        const Y = lat => H / 2 - (mercY(lat) - cy) * s;

        const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Map of open roles by location" });
        const k = world.scale || 10;
        // flat [lon*k, lat*k, ...] arrays -> path data, skipping shapes entirely off-screen
        const toPath = (flat, close) => {
            let d = "", minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (let i = 0; i < flat.length; i += 2) {
                const px = X(flat[i] / k), py = Y(flat[i + 1] / k);
                if (px < minX) minX = px; if (px > maxX) maxX = px;
                if (py < minY) minY = py; if (py > maxY) maxY = py;
                d += (i ? "L" : "M") + px.toFixed(1) + " " + py.toFixed(1);
            }
            if (maxX < 0 || minX > W || maxY < 0 || minY > H) return "";
            return close ? d + "Z" : d;
        };
        // graticule every 10 degrees, under the land: the "chart table" look
        let grat = "";
        for (let lon = -180; lon <= 180; lon += 10) grat += `M${X(lon).toFixed(1)} ${Y(80).toFixed(1)}L${X(lon).toFixed(1)} ${Y(-80).toFixed(1)}`;
        for (let lat = -80; lat <= 80; lat += 10) grat += `M${X(-180).toFixed(1)} ${Y(lat).toFixed(1)}L${X(180).toFixed(1)} ${Y(lat).toFixed(1)}`;
        svgEl("path", { class: "map-grat", d: grat }, svg);
        svgEl("path", { class: "map-land", d: world.land.map(r => toPath(r, true)).join("") }, svg);
        svgEl("path", { class: "map-border", d: world.borders.map(r => toPath(r, false)).join("") }, svg);

        const maxC = Math.max(1, ...pts.map(p => p.count));
        const radius = p => 4 + Math.sqrt(p.count / maxC) * 16;
        for (const p of pts) {   // largest first, so small dots sit on top and stay hoverable
            const c = svgEl("circle", { class: "map-dot" + (p.remote ? " remote" : ""),
                cx: X(p.lon).toFixed(1), cy: Y(p.lat).toFixed(1), r: radius(p).toFixed(1) }, svg);
            const what = `${p.count} ${p.remote ? "remote " : ""}role${p.count === 1 ? "" : "s"}`;
            c.addEventListener("pointermove", e => Charts.showTooltip(e.clientX, e.clientY, p.label,
                [{ color: C.yellow, value: String(p.count), name: p.remote ? "remote roles (region)" : "open roles" }]));
            c.addEventListener("pointerleave", Charts.hideTooltip);
            c.setAttribute("aria-label", `${p.label}: ${what}`);
        }
        // name the biggest hubs outright; the rest are on hover
        const placed = [];
        for (const p of pts.slice(0, 6)) {
            const text = `${p.label} ${p.count}`, tw = text.length * 6.6;   // ~11px mono
            // right of the dot, or flipped to its left when it would run off the edge
            const right = X(p.lon) + radius(p) + 5 + tw <= W - 8;
            const tx = right ? X(p.lon) + radius(p) + 5 : X(p.lon) - radius(p) - 5, ty = Y(p.lat) + 4;
            const lx = right ? tx : tx - tw;   // left edge of the label box
            if (lx < 8 || placed.some(([a, b, w]) => lx < a + w + 6 && a < lx + tw + 6 && Math.abs(b - ty) < 14)) continue;
            placed.push([lx, ty, tw]);
            svgEl("text", { class: "map-label", x: tx.toFixed(1), y: ty.toFixed(1),
                "text-anchor": right ? "start" : "end" }, svg).textContent = text;
        }
        el.replaceChildren(svg);
    }

    // pill for an event: republishes show HOW they happened, edits show WHAT changed
    function editSummary(ev) {
        return Object.entries(ev.changes || {}).map(([f, v]) => f === "description"
            ? "description rewritten"
            : `${f.replace("_", " ")}: ${v.from || "(none)"} → ${v.to || "(none)"}`).join("; ");
    }
    function eventChip(ev) {
        if (ev.type === "republished")
            return h("span", { class: "chip republished", title: `reposted: ${REPOST_KINDS[ev.kind] || "posted again"}` },
                ev.kind || "reposted");
        if (ev.type === "edited") return h("span", { class: "chip edited", title: editSummary(ev) }, "edited");
        return chip(ev.type);
    }

    // ---- the tag key: each pill, a tiny lifeline of what happened, and a few words ----
    // The glyphs use the lifeline's own marks (bar = listed, gap = off the feed, tall accent tick
    // = reposted, short accent tick = date moved, red = taken down, violet = edited), so the
    // key also teaches how to read the lifelines on the company pages.
    const GLYPHS = {   // [bars [x1, x2, dashed?], ticks [class, x, half-height]] on a 48 x 12 box
        opened:      [[[16, 48]], []],
        initialized: [[[0, 48]], []],
        refreshed:   [[[0, 48]], [["ll-refresh", 24, 4]]],
        relisted:    [[[0, 18], [30, 48]], [["ll-close", 18, 4], ["ll-repost", 30, 5]]],
        "new id":    [[[0, 18], [30, 48, true]], [["ll-close", 18, 4], ["ll-repost", 30, 5]]],
        edited:      [[[0, 48]], [["ll-edit", 24, 3]]],
        closed:      [[[0, 30]], [["ll-close", 30, 4]]],
        back:        [[[0, 18], [30, 48]], [["ll-close", 18, 4]]],
    };
    function tagGlyph(kind) {
        const [bars, ticks] = GLYPHS[kind];
        const svg = svgEl("svg", { class: "lifeline tag-glyph", viewBox: "0 0 48 12", "aria-hidden": "true" });
        svgEl("line", { class: "ll-track", x1: 0, x2: 48, y1: 6, y2: 6 }, svg);
        for (const [a, b, dashed] of bars)
            svgEl("line", { class: "ll-listed" + (dashed ? " other" : ""), x1: a, x2: b, y1: 6, y2: 6 }, svg);
        for (const [cls, x, half] of ticks)
            cls === "ll-repost" || cls === "ll-edit"
                ? svgEl("rect", { class: cls, x: x - 1, y: 6 - half, width: 2, height: half * 2 }, svg)
                : svgEl("line", { class: cls, x1: x, x2: x, y1: 6 - half, y2: 6 + half }, svg);
        return svg;
    }
    // items: [pill node, glyph kind, caption]
    // shown on demand: a small button that opens a panel over the page, one tag per row in
    // aligned columns, so the little lines stack and refreshed / relisted / new id compare at a
    // glance. `align` says which edge of the button the panel hangs from.
    const tagKey = (items, align = "left") => h("details", { class: `tag-help ${align}` },
        h("summary", { class: "mini-btn", title: "What the tags in this list mean" }, "What the tags mean"),
        h("div", { class: "tag-key", role: "note", "aria-label": "What the tags mean" },
            items.flatMap(([pill, kind, text]) => [h("span", { class: "tag-key-pill" }, pill), tagGlyph(kind), h("span", { class: "tag-key-text" }, text)])));
    // one open key at a time; a click elsewhere or Escape closes it
    document.addEventListener("click", e => {
        for (const d of document.querySelectorAll("details.tag-help[open]")) if (!d.contains(e.target)) d.open = false;
    });
    document.addEventListener("keydown", e => {
        if (e.key === "Escape") for (const d of document.querySelectorAll("details.tag-help[open]")) d.open = false;
    });
    const repostPill = kind => eventChip({ type: "republished", kind });
    const COMPANY_KEY = () => tagKey([
        [chip("opened"), "opened", "first time up"],
        [chip("initialized"), "initialized", "already up when tracking began"],
        [repostPill("refreshed"), "refreshed", "never came down, date moved to look new"],
        [repostPill("relisted"), "relisted", "taken down, the same ad reposted"],
        [repostPill("new id"), "new id", "taken down, posted again as a new ad"],
        [eventChip({ type: "edited" }), "edited", "changed in place"],
        [chip("closed"), "closed", "taken down"],
    ], "right");

    function renderSidebar(slug, A) {
        const { cfg, state, jobs } = A;
        const factRow = (k, v, help) => h("div", { class: "row", title: help || null },
            h("dt", {}, k), h("dd", {}, v instanceof Node ? v : String(v)));

        // every logo is rendered as a white silhouette on the dark sidebar; with
        // logo_invert: false in config the file is shown untouched.
        const logo = h("img", {
            src: cfg.logo || `assets/companies/${slug}.png`, alt: `${cfg.name || slug} logo`,
            class: cfg.logo_invert === false ? "logo-keep" : "", "data-co": slug,
        });
        const logoBox = h("div", { class: "side-logo" }, logo);
        logo.onerror = () => {                      // no logo file: show the name big instead
            logoBox.replaceChildren(h("b", { style: "font-size:20px;color:#fff" }, (cfg.name || slug).toUpperCase()));
        };

        // "ATS response": the status code the feed returned on the last poll (no error == it answered
        // 200; an outage carries the error code), stamped with the bot's run time. A feed that
        // answered with an empty board is shown as such while the poller confirms it.
        const err = state.feed_error, empty = state.empty_polls;
        const feedStatus = h("span", {
            class: "feed-pill " + (err ? "bad" : empty ? "warn" : "ok"),
            title: err ? err.message : empty ? `The feed listed no jobs on the last ${empty} poll(s). Roles are only closed once it stays empty for 3 polls in a row.` : "OK",
        }, (err ? (err.code ? String(err.code) : err.message) : empty ? `empty ${empty}/3` : "200")
            + (polledAt ? ` · ${fmtStamp(polledAt)}` : ""));

        const depts = new Set(jobs.map(j => deptOf(cfg, j)).filter(Boolean)).size;
        const hybrid = jobs.filter(isHybrid).length;
        const derived = [
            ["Departments", depts || "not published", depts ? "" : "This feed does not say which department a role belongs to."],
            ["Locations", new Set(jobs.map(j => j.location).filter(Boolean)).size],
            ["Remote roles", jobs.filter(isRemote).length, "Fully remote only. Hybrid roles still bind you to an office."],
            hybrid ? ["Hybrid roles", hybrid] : null,
            ["Ghost roles", A.ghost, `Ghost jobs: listed ${GHOST_DAYS}+ days without ever closing or being reposted, often a standing talent-pipeline ad rather than a live vacancy.`],
            ["Last 30 days", `+${A.opened30} / −${A.closed30}`, "Roles that came into the feed (new or back) vs roles that left it."],
            ["Momentum", signalChip(A.signal), SIGNALS[A.signal]],
            ["Tracking since", A.seed ? fmtDate(A.seed) : "n/a"],
            ["Feed", `${cap(state.source)} (public)`],
            ["ATS response", feedStatus],
            ["Last change", state.fetched_at ? fmtStamp(state.fetched_at) : "n/a"],
        ].filter(Boolean);

        document.getElementById("detail").replaceChildren(
            logoBox,
            h("dl", { class: "side-facts" },
                safeUrl(cfg.website) ? factRow("Homepage", h("a", { href: safeUrl(cfg.website), target: "_blank", rel: "noopener" },
                    cfg.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""))) : null,
                ...Object.entries(cfg.facts || {}).map(([k, v]) => factRow(k, v)),
                cfg.partners && cfg.partners.length
                    ? h("div", { class: "row row-stack" }, h("dt", {}, "Partners"),
                        h("dd", {}, cfg.partners.map(p => h("div", {}, p))))
                    : null),
            h("div", { class: "side-sect" }, "Hiring footprint"),
            h("dl", { class: "side-facts" }, derived.map(([k, v, help]) => factRow(k, v, help))));
    }

    // weekly in/out of the feed for the momentum chart: every week (Monday start) since tracking
    // began, empty weeks included, so a quiet stretch shows as a gap rather than vanishing
    function weeklyFlow(A) {
        const inW = new Map(), outW = new Map();
        for (const e of A.events) {
            if (!e.date) continue;
            const w = weekStart(e.date);
            if (A.arrives(e)) inW.set(w, (inW.get(w) || 0) + 1);
            else if (e.type === "closed") outW.set(w, (outW.get(w) || 0) + 1);
        }
        const weeks = [];
        if (A.seed) for (let t = Date.parse(weekStart(A.seed) + "T00:00:00Z"); t <= Date.now(); t += 7 * DAY_MS)
            weeks.push(new Date(t).toISOString().slice(0, 10));
        return { weeks, came: weeks.map(w => inW.get(w) || 0), left: weeks.map(w => outW.get(w) || 0) };
    }

    function renderCompany(slug, A) {
        const app = document.getElementById("app");
        const { cfg, state, events, jobs } = A;
        const republishes = events.filter(e => e.type === "republished");
        const kindTotals = {};
        for (const e of republishes) kindTotals[e.kind] = (kindTotals[e.kind] || 0) + 1;
        const edits = events.filter(e => e.type === "edited").length;
        const nowMs = Date.now();

        const meta = document.getElementById("poll-meta");
        const ranAt = polledAt ? `${fmtStamp(polledAt)} ${zoneLabel()}` : "";
        if (state.feed_error) {
            meta.textContent = `Feed unavailable (${state.feed_error.message})` + (ranAt ? `, checked ${ranAt}` : "");
            meta.classList.add("feed-down");
        } else {
            meta.textContent = ranAt ? `Last bot run: ${ranAt}` : "";
            meta.classList.remove("feed-down");
        }
        renderSidebar(slug, A);

        // --- head: the company's name set big, and the story in one sentence ---
        const name = cfg.name || slug;
        const closedN = events.filter(e => e.type === "closed").length;
        const topKind = Object.entries(kindTotals).sort((a, b) => b[1] - a[1])[0];
        const HOW = { refreshed: "by refreshing the publish date", relisted: "by unlisting and relisting them", "new id": "under fresh ids" };
        const dek = h("p", { class: "dek" },
            `${name} lists `, h("b", {}, `${state.job_count} open role${state.job_count === 1 ? "" : "s"}`), ". ",
            A.seed ? `Since ${fmtLong(A.seed)} it has ` : "It has ",
            republishes.length
                ? [`reposted roles `, h("em", {}, `${republishes.length} time${republishes.length === 1 ? "" : "s"}`),
                    topKind ? `, ${Object.keys(kindTotals).length > 1 ? "mostly " : ""}${HOW[topKind[0]] || topKind[0]}` : "", ", "]
                : "not reposted a single role, ",
            edits ? `edited ${edits} in place and closed ${closedN}.` : `and closed ${closedN}.`,
            A.ghost ? [" ", h("b", {}, `${A.ghost} ghost role${A.ghost === 1 ? "" : "s"}`), ` ha${A.ghost === 1 ? "s" : "ve"} sat open for ${GHOST_DAYS}+ days without ever moving.`] : "");
        const head = h("header", { class: "co-head" }, h("h1", {}, name), dek);

        // --- hero: overview map | figures column --- both follow the page's clock (paintHero,
        // below the roles section, fills them in and repaints them when a day is picked)
        const tiles = h("div", { id: "tiles" });
        const mapEl = h("div", { id: "map" });
        const mapBadge = h("span", { class: "map-badge" }, "Open roles by location");
        const hero = h("div", { class: "hero" },
            h("div", { class: "map-card" },
                mapBadge, mapEl,
                h("div", { class: "map-legend" }, h("span", {}, h("i"), "on site"), h("span", {}, h("i", { class: "remote" }), "remote, by region"))),
            tiles);

        // --- current picture ---
        const months = monthRange(jobs);
        const perMonth = months.map(m => jobs.filter(j => monthKey(j.published_at) === m).length);
        const hasDepts = jobs.some(j => deptOf(cfg, j));
        const gridNow = h("div", { class: "chart-grid" },
            card("Postings published per month", "Publish dates of currently listed roles. A refresh repost moves the date.",
                p => Charts.columns(p, months, [{ name: "postings", color: C.blue, values: perMonth }],
                    { catLabel: monthLabel, catTitle: monthTitle })),
            card("Open roles by department", "currently listed",
                p => hasDepts
                    ? Charts.barsH(p, countBy(jobs, j => deptOf(cfg, j), 10), { color: C.blue, unit: "roles" })
                    : Charts.emptyNote(p, "This company's feed does not publish departments.")),
            card("Open roles by location", "primary location of currently listed roles",
                p => Charts.barsH(p, countBy(jobs, j => j.location, 10), { color: C.aqua, unit: "roles" })));

        // --- open roles per day (feeds the timeline under the hero) ---
        const oot = openOverTime(events);
        // A stable roster still tells a story: carry the current count forward to today so it
        // draws a flat line to the present instead of stopping dead at the last change.
        if (oot.length) {
            const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
            const last = oot[oot.length - 1];
            if (+today > +last.t) oot.push({ t: today, v: last.v });
        }
        // --- hiring momentum --- (full width: weekly in vs out of the feed, net marked). Weekly,
        // like the timeline above it; it also stands in for the old "events per week" chart (the
        // timeline's tooltip has each day's counts by type, edits and refreshes included).
        const flow = weeklyFlow(A);
        const weekLabel = w => fmtLong(w + "T00:00:00Z").slice(0, -5);
        const weekTitle = w => `week of ${fmtLong(w + "T00:00:00Z")}${w === flow.weeks[flow.weeks.length - 1] ? " (so far)" : ""}`;
        const momentumPlot = h("div", { class: "plot" });
        const momentumCard = h("div", { class: "pcard" },
            h("div", { class: "pcard-head" }, signalChip(A.signal)),
            h("p", { class: "caption" },
                `Roles coming into the feed (new, or reposted after a close) above the line, roles leaving it below, per week; the tick marks the net. Last 30 days: +${A.opened30} / −${A.closed30}.`),
            momentumPlot);
        momentumCard._render = () => Charts.diverging(momentumPlot, flow.weeks,
            { name: "came in", color: C.aqua, values: flow.came },
            { name: "left", color: C.red, values: flow.left },
            { catLabel: weekLabel, catTitle: weekTitle, emptyMsg: "No movement observed yet." });

        // every title + location a posting ever carried, keyed by job id, so a search matches a role
        // by ANY label it has had. Companies relabel postings in place (the founding example: an
        // ICEYE role posted as "...Berlin"/Berlin was later retitled "...Germany"/Munich on the same
        // job id, then closed), so it must still be findable by its original "Berlin" label.
        const jobHistoryText = new Map();
        const addText = (id, s) => jobHistoryText.set(id, `${jobHistoryText.get(id) || ""} ${s}`.toLowerCase());
        for (const e of events) if (e.job_id) addText(e.job_id, `${e.title || ""} ${e.location || ""} ${e.job_id}`);
        for (const j of jobs) addText(j.job_id, `${j.title || ""} ${j.location || ""}`);

        // ---- the page's clock ---- `asOf` is null (today) or a day / span picked on the timeline.
        // The roles section then shows the board as it stood at the end of that day (the event log
        // is replayed up to it), lifelines stop there, and changes inside the picked days are marked.
        const tEnd = () => asOf ? Math.min((asOf.to + 1) * DAY_MS, nowMs) : nowMs;
        const before = (e, t) => !e.date || Date.parse(e.date) < t;
        const inWin = e => !!asOf && !!e.date && Date.parse(e.date) >= asOf.from * DAY_MS && Date.parse(e.date) < tEnd();
        const dayLabel = d => fmtLong(new Date(d * DAY_MS).toISOString());
        const asOfLabel = () => !asOf ? "" : asOf.from === asOf.to ? dayLabel(asOf.from)
            // "7 Jul – 18 Dec 2026": the year once when both ends share it
            : dayLabel(asOf.from).slice(-4) === dayLabel(asOf.to).slice(-4)
                ? `${dayLabel(asOf.from).slice(0, -5)} – ${dayLabel(asOf.to)}` : `${dayLabel(asOf.from)} – ${dayLabel(asOf.to)}`;
        // postings in the feed at time t: each one as its latest snapshot (events carry the whole
        // posting: title, location, publish date, link), so a relabelled role reads as it did then
        const rosterAt = t => {
            const live = new Map();
            for (const e of events) {                      // oldest first (normalizeEvents)
                if (!e.job_id || !e.date || !LIFECYCLE_TYPES.includes(e.type)) continue;
                if (Date.parse(e.date) >= t) break;
                if (e.type === "closed") live.delete(e.job_id);
                else live.set(e.job_id, e);
            }
            return [...live.values()];
        };
        // a role as it stood at time t: only what had happened by then
        const roleAt = (r, t) => {
            if (!asOf) return r;
            const evs = r.events.filter(e => before(e, t));
            const reps = evs.filter(e => e.type === "republished");
            const kinds = {};
            for (const e of reps) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
            const first = evs.filter(e => e.type !== "closed" && e.type !== "noted_manual")
                .reduce((m, e) => MIN_DAY(m, e.published_at || e.date), "");
            return { ...r, events: evs, reposts: reps.length, repostEvents: reps, kinds, first,
                publishes: evs.filter(e => PUBLISH_TYPES.has(e.type)).length,
                lastDate: (evs.find(e => e.type !== "noted_manual") || {}).date || "" };
        };

        // ---- one roles section, three views ---- open postings, roles that were reposted, and
        // postings that closed. They share one search, one severity filter, one pager and one key,
        // and every row carries its role's lifeline on the same time axis (tracking start to the
        // page's clock), so the key explains everything on screen.
        const llStart = Date.parse(A.seed) || nowMs - 180 * DAY_MS;
        const liveNow = new Set(jobs.map(j => j.job_id));
        // severity a role had WHEN IT CLOSED (how long it had been listed since first sighting,
        // not "now"); fixed per event, so computed once
        const closedAll = events.filter(e => e.type === "closed")
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
        const closedSevMap = new Map(closedAll.map(ev =>
            [ev, sevByDays(A.daysListed(ev), A.repostsBefore(ev.job_id, ev.date))]));

        // rows for all three views at the page's clock; rebuilt only when the clock moves
        let base = null;
        const buildBase = () => {
            const t = tEnd(), tIso = new Date(t).toISOString();
            const roster = asOf ? rosterAt(t) : jobs;
            const roleCache = new Map();
            const roleT = r => roleCache.get(r) || (roleCache.set(r, roleAt(r, t)), roleCache.get(r));
            const open = roster.map(j => {
                const p = A.postings.get(j.job_id);
                const history = (p ? p.events : []).filter(e => before(e, t));
                const ev = history.find(e => e.type !== "closed") || { type: "initialized", date: state.fetched_at };
                const prior = [...new Set(history.map(labelOf).filter(Boolean))].filter(l => l !== labelOf(j));
                let sev, ghost;
                if (!asOf) { sev = A.jobSev(j); ghost = A.isGhost(j); }
                else {
                    const age = ageDays(A.postingStart(j.job_id) || j.published_at, t);
                    const reps = A.repostsBefore(j.job_id, tIso);
                    sev = sevByDays(age, reps);
                    ghost = age >= GHOST_DAYS && reps === 0 && !history.some(e => e.type === "closed");
                }
                return { key: j.job_id, j, ev, history, prior, sev, ghost, role: roleT(A.roleOfId(j.job_id)),
                    changed: history.some(inWin) };
            });
            const openKeys = new Set(roster.map(j => A.roleOfId(j.job_id).key));
            const reposted = [...A.roles.values()].map(roleT).filter(r => r.reposts > 0).map(r => {
                const isOpen = openKeys.has(r.key);
                const alive = Math.max(0, Math.floor(((isOpen ? t : Date.parse(r.lastDate)) - Date.parse(MIN_DAY(r.first, r.noted))) / DAY_MS));
                return { key: r.key, r, isOpen, sev: sevByDays(Number.isFinite(alive) ? alive : 0, r.reposts), changed: r.events.some(inWin) };
            }).sort((a, b) => b.r.reposts - a.r.reposts || (a.r.title || "").localeCompare(b.r.title || ""));
            const closed = closedAll.filter(ev => before(ev, t)).map(ev => ({
                key: ev, ev, sev: closedSevMap.get(ev), role: roleT(A.roleOfId(ev.job_id)), changed: inWin(ev) }));
            base = { t, open, reposted, closed };
        };

        const ROLE_VIEWS = { open: "Open", reposted: "Reposted", closed: "Closed" };
        const LL_COL = { label: "Lifeline", w: LL_W + 20 };
        const REP_COLS = [
            { label: "Role", w: 0 }, { label: "Location", w: 120 }, LL_COL, { label: "Posted", w: 76 },
            { label: "How", w: 150 }, { label: "Cadence", w: 90 }, { label: "Severity", w: 104 }, { label: "Status", w: 92 },
        ];
        const CLOSED_COLS = [
            { label: "Closed", w: 140 }, { label: "Title", w: 0 }, { label: "Location", w: 140 }, LL_COL,
            { label: "Severity", w: 104 }, { label: "Days listed", w: 104 }, { label: "ATS id", w: 96 },
        ];
        const lifelineCell = role => h("td", { class: "ll-cell" }, lifeline(role, llStart, base.t));
        const matchers = {
            open: (r, q) => (r.j.title || "").toLowerCase().includes(q)
                || (r.j.location || "").toLowerCase().includes(q)
                || (r.ev.kind || r.ev.type || "").toLowerCase().includes(q)
                || (q === "ghost" && r.ghost)
                || (jobHistoryText.get(r.j.job_id) || "").includes(q),   // match any past label
            reposted: ({ r }, q) => r.events.some(e => `${e.title || ""} ${e.location || ""} ${e.job_id || ""}`.toLowerCase().includes(q))
                || `${r.title} ${r.location}`.toLowerCase().includes(q),
            closed: ({ ev }, q) => (ev.title || "").toLowerCase().includes(q) || (ev.location || "").toLowerCase().includes(q)
                || (jobHistoryText.get(ev.job_id) || "").includes(q),   // e.g. find the "Berlin" role that closed as "Germany"
        };
        const toggleRow = k => { logOpen.has(k) ? logOpen.delete(k) : logOpen.add(k); refreshRoles(); };
        const onSort = i => {
            if (logSort.col === i) logSort.dir *= -1;
            else logSort = { col: i, dir: LOG_COLS[i].defDir };
            logPage = 0;
            refreshRoles();
        };
        // marks: rows (and history lines) that changed inside the picked days
        const winMarks = hist => asOf ? new Set(hist.filter(inWin)) : null;
        const tableFor = (view, shown, height) => {
            const live = asOf ? null : liveNow;   // "open now" tags only make sense today
            if (view === "open") return logTable(shown, onSort, toggleRow, height, { lifelineCell, marks: winMarks });
            if (view === "reposted") return fixedTable(REP_COLS, plainHead(REP_COLS), shown.flatMap(({ key, r, isOpen, sev, changed }) => {
                const open = logOpen.has(key);
                const cad = A.cadence(r);
                const rows = [h("tr", { class: "has-history" + (changed ? " in-win" : "") },
                    h("td", { class: "wrap", title: r.title || "" },
                        rowToggle(open, `Show posting history (${r.events.length} events)`, () => toggleRow(key)), r.title),
                    h("td", { title: r.location || "" }, r.location || ""),
                    lifelineCell(r),
                    h("td", { class: "num", title: `times put up: the numbered lines of its history. First seen ${fmtDate(MIN_DAY(r.first, r.noted))}` }, `${r.publishes}×`),
                    h("td", { title: Object.keys(r.kinds).map(k => `${k}: ${REPOST_KINDS[k]}`).join("\n") }, kindsText(r.kinds)),
                    h("td", { class: "num", title: cad ? `reposted about every ${cad} days` : "needs two reposts to tell" }, cad ? `~${cad}d` : ""),
                    h("td", {}, chip(`sev-${sev}`, sev)),
                    h("td", {}, chip(isOpen ? "opened" : "closed", isOpen ? "open" : "closed")))];
                if (open) rows.push(historyRow(REP_COLS.length, r.events, true, labelOf(r), live, winMarks(r.events)));   // a role may span several ids
                return rows;
            }), height);
            return fixedTable(CLOSED_COLS, plainHead(CLOSED_COLS), shown.flatMap(({ key, ev, sev, role, changed }) => {
                const can = role.events.length > 1, open = can && logOpen.has(key);
                const rows = [h("tr", { class: (can ? "has-history" : "") + (changed ? " in-win" : "") },
                    h("td", { class: "dt" }, fmtStamp(ev.date)),
                    h("td", { class: "wrap", title: ev.title || "" },
                        can ? rowToggle(open, `Show role history (${role.events.length} events)`, () => toggleRow(key)) : h("span", { class: "row-toggle-gap" }),
                        jobLink(ev)),
                    h("td", { title: ev.location || "" }, ev.location || ""),
                    lifelineCell(role),
                    h("td", {}, chip(`sev-${sev}`, sev)),
                    h("td", { class: "num", title: `published ${fmtPublished(ev.published_at)}, first sighting ${fmtDate(A.postingStart(ev.job_id) || ev.published_at)}` },
                        String(A.daysListed(ev))),
                    atsIdCell(ev.job_id))];
                if (open) rows.push(historyRow(CLOSED_COLS.length, role.events, true, labelOf(ev), live, new Set([ev])));
                return rows;
            }), height);
        };

        const rolesTitle = h("h2", {});
        const viewSeg = h("div", { class: "seg-toggle role-views" });
        const asOfPill = h("button", { class: "flow-daypill", title: "Back to today", onclick: () => setAsOf(null) });
        const rolesSearch = h("input", {
            class: "log-search", type: "search", placeholder: "Filter by title, past titles…",
            value: logQuery, "aria-label": "Filter roles",
            oninput: e => { logQuery = e.target.value; logPage = 0; refreshRoles(); },
        });
        const rolesControls = h("span", { class: "log-controls" });
        const sevSlot = h("div", { class: "log-legend-slot" });
        const rolesBody = h("div");
        const rolesPager = h("div");

        function refreshRoles() {
            if (!base) buildBase();
            const lists = { open: base.open, reposted: base.reposted, closed: base.closed };
            const all = lists[roleView];
            const q = logQuery.trim().toLowerCase();
            const searched = all.filter(r => (!q || matchers[roleView](r, q)) && (!onlyChanged || r.changed));
            const filtered = searched.filter(r => logSev.size === 0 || logSev.has(r.sev));
            if (roleView === "open") {
                const col = LOG_COLS[logSort.col];
                filtered.sort((a, b) => {
                    const va = col.val(a), vb = col.val(b);
                    return (va < vb ? -1 : va > vb ? 1 : 0) * logSort.dir;
                });
            }
            const pg = pageOf(filtered, logPage, logSize);
            logPage = pg.page;

            rolesTitle.textContent = "Roles";   // the date pill says when
            asOfPill.hidden = !asOf;
            if (asOf) asOfPill.replaceChildren(asOf.from === asOf.to ? `as of ${asOfLabel()}` : asOfLabel(), h("span", {}, "×"));
            viewSeg.replaceChildren(...Object.entries(ROLE_VIEWS).map(([v, label]) =>
                h("button", { class: roleView === v ? "active" : "", "aria-pressed": String(roleView === v),
                    title: v === "reposted" ? "Roles reposted at least once (relisted, refreshed or new id), open or closed" : null,
                    onclick: () => { if (roleView !== v) { roleView = v; logPage = 0; logSev = new Set(); refreshRoles(); } } },
                    label, h("b", {}, String(lists[v].length)))));
            // the severity strip counts what the view shows before its own filter, so every
            // count stays visible while one is picked
            sevSlot.replaceChildren(severityLegend(tallySev(searched, r => r.sev), logSev, () => { logPage = 0; refreshRoles(); }));

            const ds = defaultSort();
            const modified = logQuery.trim() || logSev.size || onlyChanged || logSort.col !== ds.col || logSort.dir !== ds.dir;
            const changedN = all.filter(r => r.changed).length;
            rolesControls.replaceChildren(...present([
                asOf ? h("button", { class: "mini-btn" + (onlyChanged ? " on" : ""), "aria-pressed": String(onlyChanged),
                    title: `Only rows with a change ${asOf.from === asOf.to ? "on that day" : "in those days"}`,
                    onclick: () => { onlyChanged = !onlyChanged; logPage = 0; refreshRoles(); } },
                    `Changed then (${changedN})`) : null,
                sizeToggle(logSize, filtered.length, n => { logSize = n; logPage = 0; refreshRoles(); }),
                modified ? h("button", { class: "mini-btn", onclick: () => {
                    logQuery = ""; rolesSearch.value = ""; logSev = new Set(); logPage = 0; onlyChanged = false; logSort = defaultSort(); refreshRoles();
                } }, "Reset") : null,
            ]));

            rolesBody.replaceChildren(filtered.length
                ? tableFor(roleView, pg.shown, bodyHeight(Math.min(logSize, filtered.length)))
                : h("p", { class: "caption roles-empty" }, all.length
                    ? "No roles match these filters."
                    : roleView === "reposted" ? "No role had been reposted by then."
                    : roleView === "closed" ? "No roles had closed by then." : "No open roles."));
            rolesPager.replaceChildren(...present([
                pager(logPage, pg.pages, logSize, filtered.length, p => { logPage = p; refreshRoles(); })]));
        }

        const rolesSection = h("section", { class: "roles" },
            h("div", { class: "sect-head" }, rolesTitle, viewSeg, asOfPill, rolesSearch, rolesControls,
                COMPANY_KEY()),   // what the tags and the lifelines mean, on demand
            sevSlot,
            rolesBody,
            rolesPager);

        // ---- the timeline: open roles per day, reposts as bars under it. Click a day or drag
        // across days to rewind the roles section; the same day again goes back to today.
        const ootT = oot.map(p => +p.t);
        const openAt = ms => { let v = 0; for (let i = 0; i < ootT.length && ootT[i] <= ms; i++) v = oot[i].v; return v; };
        const dayCount = new Map();   // "day|type" -> count
        for (const e of events) {
            if (!e.date || !CHANGE_TYPES.includes(e.type)) continue;
            const k = `${Math.floor(Date.parse(e.date) / DAY_MS)}|${e.type}`;
            dayCount.set(k, (dayCount.get(k) || 0) + 1);
        }
        const cnt = (d, type) => dayCount.get(`${d}|${type}`) || 0;
        const repBars = [];
        if (oot.length) for (let d = Math.floor(ootT[0] / DAY_MS); d <= Math.floor(nowMs / DAY_MS); d++)
            repBars.push({ t: new Date(d * DAY_MS), v: cnt(d, "republished") });
        const timePlot = h("div", { class: "plot" });
        const timeCard = h("section", { class: "pcard time-card" },
            h("div", { class: "home-cards-head" }, h("h2", {}, "Open roles over time"),
                h("span", { class: "caption" }, "replayed from the event log; click a day or drag across days to see the roles below as they stood then")),
            timePlot);
        timeCard._render = () => {
            if (oot.length < 2) {
                Charts.emptyNote(timePlot, `${oot.length} data point so far (${state.job_count} open roles). The line fills in once tracking spans a day.`);
                return;
            }
            const one = asOf && asOf.from === asOf.to;
            Charts.timeLine(timePlot, [{ name: "open roles", color: C.blue, points: oot }], {
                area: true, zeroBase: false, height: 200,
                tipTitle: t => fmtLong(t.toISOString()),
                tipRows: t => {
                    const d = Math.round(+t / DAY_MS);
                    return [
                        { color: C.blue, value: openAt((d + 1) * DAY_MS - 1), name: "open at day's end" },
                        { color: C.aqua, value: cnt(d, "opened"), name: "opened" },
                        { color: C.yellow, value: cnt(d, "republished"), name: "reposted" },
                        { color: C.violet, value: cnt(d, "edited"), name: "edited" },
                        { color: C.red, value: cnt(d, "closed"), name: "closed" },
                    ];
                },
                bars: { name: "reposts per day", color: C.yellow, height: 48, unit: "a day", points: repBars,
                    help: "Every time HR reposted a role that day: relisted, refreshed, or posted again under a new id." },
                band: asOf && !one ? [(asOf.from - 0.5) * DAY_MS, (asOf.to + 0.5) * DAY_MS] : null,
                picked: one ? asOf.from * DAY_MS : null,
                onPick: t => {
                    const d = Math.round(+t / DAY_MS);
                    setAsOf(one && asOf.from === d ? null : { from: d, to: d });
                },
                onPickRange: (a, b) => setAsOf({ from: Math.round(+a / DAY_MS), to: Math.round(+b / DAY_MS) }),
            });
        };
        function setAsOf(w) {
            // today alone is just "today"; a span may run up to today (its end is clamped to now)
            const today = Math.floor(nowMs / DAY_MS);
            asOf = !w || w.from >= today ? null : { from: w.from, to: Math.min(w.to, today) };
            if (!asOf) onlyChanged = false;
            base = null; logPage = 0;
            timeCard._render();
            refreshRoles();
            paintHero(true);
        }
        refreshRoles();

        // ---- the hero at the page's clock: tiles count what had happened by then, the map shows
        // the roles open then. The map keeps today's frame and only widens when the past needs it,
        // so dots grow and shrink in place instead of the whole map jumping.
        function paintHero(drawMap) {
            const t = tEnd(), past = events.filter(e => before(e, t));
            const reps = past.filter(e => e.type === "republished");
            const kinds = {};
            for (const e of reps) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
            const nEdits = past.filter(e => e.type === "edited").length;
            const life = past.filter(e => LIFECYCLE_TYPES.includes(e.type));
            const in30 = life.filter(e => t - Date.parse(e.date) <= 30 * DAY_MS);
            const came = in30.filter(A.arrives).length, left = in30.filter(e => e.type === "closed").length;
            const hc = [...past].reverse().find(e => e.type === "headcount_manual") || null;
            const openN = asOf ? base.open.length : state.job_count;
            const showFlow = asOf ? A.seed && t - Date.parse(A.seed) > 42 * DAY_MS : A.signal !== "new";
            const then = asOf ? ` at the end of ${dayLabel(asOf.to)}` : "";
            tiles.replaceChildren(...present([
                tile(openN, asOf ? "open roles then" : "open roles", showFlow ? `+${came} / −${left} in ${asOf ? "the 30 days before" : "30 days"}` : null, false,
                    asOf ? `Positions listed in the company's public feed${then}.` : "Positions currently listed in the company's public feed."),
                tile(reps.length, "reposted", kindsText(kinds) || "none observed", true,
                    `Times HR reposted a role since tracking began${then}: relisted under the same id, refreshed publish date, or posted again under a new id.`),
                tile(nEdits, "edited in place", `${past.length} events since ${A.seed ? fmtDate(A.seed) : "n/a"}`, false,
                    "Postings changed without closing: title, location, workplace type or description. The event count covers every line in the log."),
                hc ? tile(hc.value.toLocaleString("en-US"), "headcount", `${hc.source}, ${fmtDate(hc.date)}, manual`, false,
                    "Most recent headcount, entered by hand from a public source. Never scraped or automated.") : null,
            ]));
            mapBadge.textContent = asOf ? `Open roles by location, ${dayLabel(asOf.to)}` : "Open roles by location";
            if (drawMap) setupMap(mapEl, asOf ? base.open.map(r => r.j) : jobs, jobs);
        }
        paintHero(false);   // the map draws once the page is attached (setupMap below)


        // --- how long roles live --- the lifespan scatter (every role: days alive vs times posted)
        // beside the time-to-close spread (closed roles only). Both read in days, on the severity
        // model's own cutoffs, so they line up with the chips in the roles table.
        const scatterPts = [...A.roles.values()].map(r => {
            const open = A.openRoleKeys.has(r.key);
            const start = Date.parse(MIN_DAY(r.first, r.noted));
            const end = open ? nowMs : Date.parse(r.lastDate);
            return { x: Math.round((end - start) / DAY_MS), y: Math.max(1, r.publishes || 0), label: r.title,
                color: open ? C.blue : C.gray };
        }).filter(p => Number.isFinite(p.x) && p.x >= 0);
        // non-collapsible panels; rendered after attach (below) so they size to the real width
        const scatterPlot = h("div", { class: "plot" });
        const scatterCard = h("div", { class: "pcard" },
            h("h3", {}, "Lingering vs reposting"),
            h("p", { class: "caption" },
                "each dot is a role, placed by days alive (x, log scale) and how many times it has been posted (rows). The dashed line sits at 90 days alive, the severity model's stale cutoff, and is centred so the four zones stay balanced. Top rows are reposted roles; top-right is long-lived and recycled."),
            scatterPlot);
        scatterCard._render = () => scatterPts.length < 3
            ? Charts.emptyNote(scatterPlot, "Not enough roles tracked yet to show a pattern.")
            : Charts.scatter(scatterPlot, scatterPts, {
                xUnit: "d", xName: "days alive", yName: "times posted", height: 480,
                legendItems: [{ name: "open", color: C.blue }, { name: "closed", color: C.gray }],
                // y collapses onto three rows (bottom-first); "posted once" gets the bottom half
                bands: [
                    { test: v => v === 1, label: "1", weight: 2 },
                    { test: v => v === 2, label: "2", weight: 1 },
                    { test: v => v >= 3, label: "3+", weight: 1 },
                ],
                zones: {
                    x: 90,   // 90 days alive = the "stale" age cutoff from the severity model
                    cells: [
                        { q: "bl", label: "fresh", tint: "--st-good" },         // green
                        { q: "br", label: "lingering", tint: "--st-serious" },  // orange
                        { q: "tl", label: "recycled", tint: "--st-warning" },   // yellow
                        { q: "tr", label: "zombie", tint: "--st-critical" },    // red
                    ],
                },
            });

        // time to close, as one strip under the scatter: closed roles split by how long they were
        // listed, binned on the severity cutoffs (45 / 90 / 120 days) and coloured by the severity
        // that age alone would earn. The first bin is split off so quick closes stand out.
        const closesAll = events.filter(e => e.type === "closed" && e.date);
        const CLOSE_BINS = [["under 14d", 14, "fresh quick"], ["14–44d", 45, "fresh"], ["45–89d", 90, "aging"],
            ["90–119d", 120, "stale"], ["120d+", Infinity, "flagged"]];
        const closeCounts = CLOSE_BINS.map(() => 0);
        for (const e of closesAll) closeCounts[CLOSE_BINS.findIndex(([, max]) => A.daysListed(e) < max)]++;
        const closeStrip = h("div", { class: "close-strip" },
            h("div", { class: "close-strip-head" },
                h("h3", {}, "Time to close"),
                h("span", { class: "caption" }, closesAll.length
                    ? `${closesAll.length} closed role${closesAll.length === 1 ? "" : "s"}, days listed from first sighting (reposts don't restart the clock)`
                    : "no roles have closed since tracking began"),
                A.medianClose != null ? h("span", { class: "close-median" }, "median ", h("b", {}, String(Math.round(A.medianClose))), " days") : null),
            closesAll.length ? [
                h("div", { class: "sevbar-track" }, CLOSE_BINS.map(([lab, , cls], i) => closeCounts[i]
                    ? h("span", { class: `sevbar-seg ${cls.split(" ").map(c => c === "quick" ? c : `sev-${c}`).join(" ")}`,
                        style: `flex:${closeCounts[i]}`, title: `${closeCounts[i]} closed after ${lab}` }) : null)),
                h("div", { class: "close-strip-keys" }, CLOSE_BINS.map(([lab], i) => closeCounts[i]
                    ? h("span", { style: `flex:${closeCounts[i]}`, title: `${closeCounts[i]} closed after ${lab}` },
                        h("b", {}, String(closeCounts[i])), ` ${lab}`) : null)),
            ] : null);
        const lifeSection = h("section", {}, h("h2", {}, "How long roles live"), scatterCard, closeStrip);

        app.replaceChildren(...[
            head,
            hero,
            timeCard,                                                     // the page's clock: pick a day to rewind the roles
            rolesSection,                                                 // open / reposted / closed, one table
            h("section", {}, h("h2", {}, "Current picture"), gridNow),    // stat graphs below
            h("section", {}, h("h2", {}, "Hiring momentum"), momentumCard),
            lifeSection,                                                  // lifespans: scatter + time to close
        ].filter(Boolean));

        setupMap(mapEl, jobs);   // must run after the element is attached to the DOM
        // render the full-width panels now that they are attached, so they use the real width
        timeCard._render();
        momentumCard._render();
        scatterCard._render();
    }

    // ---- routing ----
    function currentSlug() {
        const hash = location.hash.replace(/^#\/?/, "");
        return companies.some(c => c.slug === hash) ? hash : "";   // "" -> overview home
    }

    function introParagraphs(cfg, slug) {
        const name = cfg.name || slug, ats = cap(cfg.ats || "ATS");
        return [
            h("p", {},
                "RepostWatch tracks how job postings change over time: when roles open, close, and get reposted. ",
                "It reads only public applicant-tracking feeds, never LinkedIn or anything behind a login."),
            h("p", {},
                h("b", {}, name), " runs its hiring on ", h("b", {}, ats),
                ", the recruiting platform behind its public careers page. RepostWatch polls that feed several times a day ",
                "and logs every change, so a role that quietly reappears month after month, or lingers open far too long, ",
                "surfaces here instead of blending in."),
        ];
    }

    async function route() {
        const slug = currentSlug();
        document.body.classList.toggle("home", !slug);
        setActiveRail(slug);
        if (!slug) {
            document.getElementById("detail").replaceChildren();
            await renderHome();
            return;
        }
        try {
            const { state, events } = await loadCompany(slug);
            renderCompany(slug, analyze(companies.find(c => c.slug === slug) || { slug }, state, events));
        } catch (err) {
            document.getElementById("app").replaceChildren(
                h("p", { class: "caption" }, `Failed to load data for ${slug}: ${err.message}`));
            document.getElementById("detail").replaceChildren();
        }
    }

    // ---- overview home ----
    function relTime(iso) {
        // compare calendar days, not elapsed hours: an event from 8pm yesterday should read
        // "yesterday" this morning, not "today" until a full 24h has passed.
        // Days are counted in the active zone (local or UTC), matching every other timestamp.
        const dayStart = ms => Date.parse(fmtStamp(new Date(ms).toISOString()).slice(0, 10) + "T00:00:00Z");
        const d = Math.round((dayStart(Date.now()) - dayStart(Date.parse(iso))) / DAY_MS);
        if (d <= 0) return "today";
        if (d === 1) return "yesterday";
        if (d < 30) return `${d}d ago`;
        if (d < 365) return `${Math.floor(d / 30)}mo ago`;
        return `${Math.floor(d / 365)}y ago`;
    }

    // overview row for one company, built on the same analysis as its own page
    function summarize(A) {
        const { sev } = A;
        // "repost pressure": how stale/recycled the roster reads, used to rank the companies
        const score = sev.flagged * 3 + sev.stale * 2 + sev.aging;
        const jobs = A.state.job_count || 0;
        return {
            A, cfg: A.cfg, jobs, sev, score, headcount: A.headcount,
            per100: A.headcount ? jobs / A.headcount * 100 : null,
            staleShare: jobs ? (sev.stale + sev.flagged) / jobs : null,
        };
    }

    // ---- company league table ---- one row per company, sortable, click through to its page.
    // Auto layout: every number column shrinks to its content (headers never truncate) and the
    // spare width goes to the roster bar, which shows each company's open roles split by severity,
    // scaled to the biggest roster, so size and staleness read in one glance.
    const sgn = n => (n > 0 ? "+" : n < 0 ? "−" : "±") + Math.abs(n);
    const LEAGUE_COLS = [
        { label: "Company", cls: "co shrink", val: r => (r.cfg.name || r.cfg.slug).toLowerCase(), dir: 1,
            cell: r => h("a", { href: `#${r.cfg.slug}` }, r.cfg.name || r.cfg.slug) },
        { label: "Open roles by severity", cls: "bar", val: r => r.staleShare ?? -1, sortLabel: "stale share",
            cell: (r, max) => h("div", { class: "rbar", style: `width:${Math.max(2, r.jobs / max * 100)}%`,
                title: SEV.map(s => `${r.sev[s]} ${s}`).join(" · ") },
                SEV.map(s => r.sev[s] ? h("span", { class: `sev-${s}`, style: `flex:${r.sev[s]}` }) : null)),
            help: "open roles split fresh / aging / stale / flagged; bar length = roster size" },
        { label: "Open", num: true, val: r => r.jobs, cell: r => String(r.jobs), help: "roles listed right now" },
        { label: "Per 100 staff", num: true, val: r => r.per100 ?? -1,
            cell: r => r.per100 == null ? "–" : r.per100.toFixed(1),
            help: "open roles per 100 employees (hand-entered headcount): how hard it hires for its size" },
        { label: "Net 30d", num: true, val: r => r.A.net30, cell: r => sgn(r.A.net30),
            tone: r => r.A.net30 < 0 ? "neg" : r.A.net30 > 0 ? "pos" : "",
            help: "roles that came into the feed minus roles that left it, last 30 days" },
        { label: "Days to close", num: true, val: r => r.A.medianClose ?? -1,
            cell: r => r.A.medianClose == null ? "–" : String(Math.round(r.A.medianClose)),
            help: "median days a role stayed listed before closing, from first sighting" },
        { label: "Stale", num: true, val: r => r.staleShare ?? -1,
            cell: r => r.staleShare == null ? "–" : `${Math.round(r.staleShare * 100)}%`,
            help: "share of open roles rated stale or flagged" },
        { label: "Ghost", num: true, val: r => r.A.ghost, cell: r => String(r.A.ghost),
            help: `ghost jobs: open roles listed ${GHOST_DAYS}+ days that never closed or got reposted` },
        { label: "Reposts 90d", num: true, val: r => r.A.reposts90, cell: r => String(r.A.reposts90),
            help: "reposts observed in the last 90 days (relisted, refreshed or new id)" },
        { label: "Signal", cls: "shrink", val: r => ["freeze", "shrinking", "steady", "growing", "new"].indexOf(r.A.signal),
            cell: r => signalChip(r.A.signal), help: "hiring momentum read from the last 30 to 42 days" },
    ];
    function leagueTable(rows) {
        let sort = { col: 2, dir: -1 };   // biggest roster first
        const max = Math.max(1, ...rows.map(r => r.jobs));
        const wrap = h("div", { class: "tablewrap" });
        const paint = () => {
            const col = LEAGUE_COLS[sort.col];
            const sorted = [...rows].sort((a, b) => {
                const va = col.val(a), vb = col.val(b);
                return (va < vb ? -1 : va > vb ? 1 : 0) * sort.dir;
            });
            const cls = c => [c.cls, c.num ? "num shrink" : ""].filter(Boolean).join(" ");
            const head = LEAGUE_COLS.map((c, i) => h("th", {
                class: `sortable ${cls(c)}`, title: c.help || null,
                onclick: () => { sort = sort.col === i ? { col: i, dir: -sort.dir } : { col: i, dir: c.dir || -1 }; paint(); },
            }, c.label, sort.col === i ? h("span", { class: "sort-arrow" }, sort.dir === 1 ? "▲" : "▼") : null));
            wrap.replaceChildren(h("table", { class: "league" },
                h("thead", {}, h("tr", {}, head)),
                h("tbody", {}, sorted.map(r => h("tr", {},
                    LEAGUE_COLS.map(c => h("td", { class: [cls(c), c.tone ? c.tone(r) : ""].filter(Boolean).join(" ") }, c.cell(r, max))))))));
        };
        paint();
        return wrap;
    }

    const sevColor = s => tok({ fresh: "--st-good", aging: "--st-warning", stale: "--st-serious", flagged: "--st-critical" }[s]);

    // drawn by its _render once it is on the page: charts size themselves to the plot's width,
    // which is 0 while the card is still detached
    function plainCard(title, caption, render) {
        const plot = h("div", { class: "plot" });
        const c = h("div", { class: "pcard" }, h("h3", {}, title), h("p", { class: "caption" }, caption), plot);
        c._render = () => render(plot);
        return c;
    }

    // a big clickable counter; `key` is what the filter stores (defaults to the label)
    function moveStat(n, label, color, activeType, onToggle, key = label) {
        const active = activeType === key;
        return h("div", {
            class: "move-stat clickable" + (active ? " active" : ""),
            role: "button", tabindex: "0",
            title: active ? `showing only ${label}, click to clear` : `show only ${label}`,
            onclick: () => onToggle(key),
            onkeydown: e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(key); } },
        }, h("b", { style: `color:${color}` }, String(n)), h("span", {}, label));
    }

    // persistent left rail: one logo chip per company, alphabetical, the current one highlighted.
    function railItem(cfg) {
        const logo = h("img", { src: cfg.logo || `assets/companies/${cfg.slug}.png`, alt: "",
            class: cfg.logo_invert === false ? "logo-keep" : "" });
        const box = h("span", { class: "nav-logo" }, logo);
        logo.onerror = () => box.replaceChildren(h("b", { class: "nav-fallback" }, cfg.name || cfg.slug));
        return h("a", { class: "nav-co", href: `#${cfg.slug}`, "data-co": cfg.slug, title: cfg.name || cfg.slug }, box);
    }

    function buildRail() {
        const sorted = [...companies].sort((a, b) =>
            (a.name || a.slug).localeCompare(b.name || b.slug, undefined, { sensitivity: "base" }));
        document.getElementById("rail").replaceChildren(
            h("div", { class: "side-intro" },
                h("p", {},
                    h("b", {}, "RepostWatch"),
                    ` tracks the public job feeds of ${companies.length} space, Earth-observation and defence companies, logging every time a role opens, closes, or is quietly reposted.`)),
            h("nav", { class: "co-nav", "aria-label": "Overview" },
                h("a", { class: "nav-co overview", href: "#", "data-co": "" }, "Overview")),
            h("div", { class: "side-sect" }, "Companies", h("span", { class: "count" }, String(companies.length))),
            h("nav", { class: "co-nav" }, sorted.map(railItem)));
    }

    function setActiveRail(slug) {
        for (const a of document.querySelectorAll("#rail .nav-co"))
            a.classList.toggle("active", (a.getAttribute("data-co") || null) === (slug || null));
    }

    async function renderHome() {
        const app = document.getElementById("app");
        app.replaceChildren(h("p", { class: "caption" }, "Loading overview…"));

        const loaded = await Promise.all(companies.map(async c => {
            try { const { state, events } = await loadCompany(c.slug); return { cfg: c, state, events }; }
            catch { return { cfg: c, state: { jobs: [], job_count: 0 }, events: [] }; }
        }));
        for (const d of loaded) d.summary = summarize(analyze(d.cfg, d.state, d.events));
        const rows = loaded.map(d => d.summary).sort((a, b) => b.score - a.score || b.jobs - a.jobs);

        // the bot's last run time (index.json polled_at), same stamp as on the company pages
        const homeMeta = document.getElementById("poll-meta");
        homeMeta.classList.remove("feed-down");
        homeMeta.textContent = polledAt ? `Last bot run: ${fmtStamp(polledAt)} ${zoneLabel()}` : "";

        const tot = Object.fromEntries(SEV.map(s => [s, 0]));
        for (const r of rows) for (const s of SEV) tot[s] += r.sev[s];

        // ---- coming and going ---- one section for the whole watchlist's changes. The chart
        // covers the entire history per day (lines: 7-day average of brand-new roles and roles
        // gone for good; bars: reposts that day). The panel under it lists one window of it: the
        // last 24 hours (default) or 7 days, rolling from now, or a day clicked on the chart.
        // The panel carries the chart's highlight tint and points up at its window, so the two
        // read as one thing. Its list is grouped by company in every window.
        //
        // kinds: new (opened), repost (republished), edited, gone (closed and never came back),
        // closed (closed, but the role was reposted later: a repost in progress, not a leave)
        const FLOW_KINDS = ["new", "repost", "edited", "gone", "closed"];   // also the row order within a company
        const FLOW_LABEL = { new: "new", repost: "reposted", edited: "edited", gone: "gone for good", closed: "closed, came back" };
        const FLOW_COLOR = { new: C.aqua, repost: C.yellow, edited: C.violet, gone: C.red, closed: tok("--faint") };
        const FLOW_GROUP_ROWS = 8;   // rows shown per company before "show all"
        const flowAll = [];          // every change, newest first
        const dayEv = new Map();     // UTC day number -> its changes
        const liveOf = new Map(rows.map(r => [r, new Set(r.A.jobs.map(j => j.job_id))]));   // ids in each feed now
        for (const r of rows) for (const e of r.A.events) {
            if (!e.date) continue;
            const kind = e.type === "opened" ? "new" : e.type === "republished" ? "repost" : e.type === "edited" ? "edited"
                : e.type === "closed" ? (r.A.isFinalClose(e) ? "gone" : "closed") : null;
            if (!kind) continue;
            const role = e.job_id ? r.A.roleOfId(e.job_id) : null;
            const x = { e, kind, cfg: r.cfg, role, live: liveOf.get(r), ms: Date.parse(e.date),
                times: (role && role.publishes) || 1 };   // times the role was put up (#1..#N in its history)
            flowAll.push(x);
            const day = Math.floor(x.ms / DAY_MS);
            if (!dayEv.has(day)) dayEv.set(day, []);
            dayEv.get(day).push(x);
        }
        flowAll.sort((a, b) => b.ms - a.ms);
        const coName = cfg => cfg.name || cfg.slug;

        const FLOW_WINDOWS = { "24h": DAY_MS, "7d": 7 * DAY_MS };
        let flowWin = "24h";         // "24h" | "7d" | {from, to}: UTC day numbers picked on the chart (equal for one day)
        let flowKind = "", flowCo = "", flowQuery = "";
        let flowOpen = new Set();    // companies expanded past FLOW_GROUP_ROWS (reset per window)
        const flowHist = new Set();  // rows (their x) whose role history is expanded inline
        const FLOW_HIST_ROWS = 8;    // history lines shown inline; the company page has the rest
        const isSpan = () => typeof flowWin === "object";
        const oneDay = () => isSpan() && flowWin.from === flowWin.to;
        const dayLabel = d => fmtLong(new Date(d * DAY_MS).toISOString());
        // "16 Oct 2026", or "3 Nov – 9 Nov 2026" (the year only once when both share it)
        const spanLabel = ({ from, to }) => from === to ? dayLabel(from)
            : dayLabel(from).slice(-4) === dayLabel(to).slice(-4)
                ? `${dayLabel(from).slice(0, -5)} – ${dayLabel(to)}` : `${dayLabel(from)} – ${dayLabel(to)}`;

        const flowPlot = h("div", { class: "plot flow-chart" });
        const flowCaret = h("span", { class: "flow-caret" });
        const flowCtl = h("div", { class: "flow-ctl" });
        const flowStats = h("div", { class: "move-row" });
        const flowBody = h("div", { class: "move-feed-wrap" });
        // the tags the list uses, each with a tiny lifeline of what happened
        const flowKey = tagKey([
            [chip("opened", "new"), "opened", "first time up"],
            [repostPill("refreshed"), "refreshed", "never came down, date moved to look new"],
            [repostPill("relisted"), "relisted", "taken down, the same ad reposted"],
            [repostPill("new id"), "new id", "taken down, posted again as a new ad"],
            [eventChip({ type: "edited" }), "edited", "changed in place"],
            [h("span", { class: "chip closed" }, "gone"), "closed", "taken down, not back"],
            [h("span", { class: "chip closed" }, "closed"), "back", "taken down, came back later"],
        ], "right");

        const setWin = w => { flowWin = w; flowOpen = new Set(); flow._render(); };
        const winSeg = h("div", { class: "seg-toggle" }, Object.keys(FLOW_WINDOWS).map(w =>
            h("button", { "data-w": w, onclick: () => { if (flowWin !== w) setWin(w); } },
                w === "24h" ? "Last 24 hours" : "Last 7 days")));
        const dayPill = h("button", { class: "flow-daypill", title: "Back to the last 24 hours", onclick: () => setWin("24h") });
        const coSel = h("select", { class: "mv-co-sel", "aria-label": "Filter by company",
            onchange: e => { flowCo = e.target.value; refreshFlowList(); } },
            h("option", { value: "" }, "All companies"),
            ...rows.map(r => r.cfg).sort((a, b) => coName(a).localeCompare(coName(b)))
                .map(c => h("option", { value: c.slug }, coName(c))));
        const search = h("input", { class: "log-search", type: "search", placeholder: "Search roles…",
            "aria-label": "Search changes",
            oninput: e => { flowQuery = e.target.value.trim(); refreshFlowList(); } });
        flowCtl.append(winSeg, dayPill, coSel, search,
            h("span", { class: "flow-hint" }, "or click a day on the chart, or drag across it"));

        const flow = h("section", { class: "pcard" },
            h("div", { class: "home-cards-head" }, h("h2", {}, "Coming and going"),
                h("span", { class: "caption" }, "every role that came, went, got reposted or edited, all companies; hover the legend for what counts")),
            flowPlot,
            h("div", { class: "flow-panel" }, flowCaret, flowCtl,
                // the counters, with the tag key in the row's bottom-right corner
                h("div", { class: "flow-stats-row" }, flowStats, flowKey),
                flowBody));

        flow._render = () => {
            // window controls reflect the state
            for (const b of winSeg.children) b.classList.toggle("active", b.dataset.w === flowWin);
            dayPill.hidden = !isSpan();
            if (isSpan()) dayPill.replaceChildren(spanLabel(flowWin), h("span", {}, "×"));

            const count = (d, kind) => (dayEv.get(d) || []).filter(x => x.kind === kind).length;
            const days = [...dayEv.keys()].filter(d => (dayEv.get(d) || []).some(x => x.kind === "new" || x.kind === "gone"));
            const first = Math.min(...days) + 6, last = Math.floor(Date.now() / DAY_MS);
            const avgIn = [], avgOut = [], repBars = [];
            let sIn = 0, sOut = 0;
            for (let d = first - 6; d <= last; d++) {
                sIn += count(d, "new") - count(d - 7, "new");
                sOut += count(d, "gone") - count(d - 7, "gone");
                if (d < first) continue;
                const t = new Date(d * DAY_MS);
                avgIn.push({ t, v: sIn / 7 });
                avgOut.push({ t, v: sOut / 7 });
                repBars.push({ t, v: count(d, "repost") });
            }
            // a rolling window or a span of days is shaded; a single picked day gets a marker line
            const band = !isSpan() ? [Date.now() - FLOW_WINDOWS[flowWin], Date.now()]
                : oneDay() ? null : [(flowWin.from - 0.5) * DAY_MS, (flowWin.to + 0.5) * DAY_MS];
            const drawn = !days.length || avgIn.length < 2
                ? Charts.emptyNote(flowPlot, "Needs a week of observed changes.")
                : Charts.timeLine(flowPlot, [
                    { name: "new roles, 7-day average", color: C.aqua, points: avgIn,
                        help: "Roles that showed up for the first time, per day, averaged over the 7 days up to each point. Reposts are not new roles. The initial import is left out." },
                    { name: "gone for good, 7-day average", color: C.red, points: avgOut,
                        help: "Roles that closed and never came back, per day, averaged over the 7 days up to each point. A close that was later reposted does not count. The latest values can still drop if a recently closed role gets reposted." },
                ], {
                    height: 240,
                    tipTitle: t => fmtLong(t.toISOString()),
                    // the tooltip gives the day's own counts, not the averages the lines draw
                    tipRows: t => {
                        const d = Math.round(+t / DAY_MS);
                        return ["new", "gone", "repost", "edited"].map(k => ({ color: FLOW_COLOR[k], value: count(d, k), name: FLOW_LABEL[k] }));
                    },
                    bars: { name: "reposts per day", color: C.yellow, height: 64, unit: "reposts a day", points: repBars,
                        help: "Every time HR reposted a role that day: relisted, refreshed, or posted again under a new id. Edits stay off the chart; they are in the list below." },
                    band,
                    picked: oneDay() ? flowWin.from * DAY_MS : null,
                    onPick: t => {
                        const d = Math.round(+t / DAY_MS);
                        // the same single day again goes back to the last 24 hours
                        setWin(oneDay() && flowWin.from === d ? "24h" : { from: d, to: d });
                    },
                    onPickRange: (a, b) => setWin({ from: Math.round(+a / DAY_MS), to: Math.round(+b / DAY_MS) }),
                });
            // point the panel up at what it lists: the picked day, or the middle of the shaded window
            if (drawn && drawn.xAt) {
                const px = oneDay() ? drawn.xAt(flowWin.from * DAY_MS) : (drawn.xAt(band[0]) + drawn.xAt(band[1])) / 2;
                flowCaret.style.left = `${Math.round(px)}px`;
                flowCaret.hidden = false;
            } else flowCaret.hidden = true;
            refreshFlowList();
        };

        // counters and the list for the current window and filters (the chart stays as it is)
        function refreshFlowList() {
            const q = flowQuery.toLowerCase();
            const inWin = !isSpan() ? flowAll.filter(x => x.ms >= Date.now() - FLOW_WINDOWS[flowWin])
                : Array.from({ length: flowWin.to - flowWin.from + 1 }, (_, i) => dayEv.get(flowWin.from + i) || []).flat();
            // base = window + company + search, as events
            const base = inWin.filter(x => (!flowCo || x.cfg.slug === flowCo)
                && (!q || (x.e.title || "").toLowerCase().includes(q) || (x.e.location || "").toLowerCase().includes(q)));
            // one row per role: all of a role's changes in the window fold into one entry, however
            // far apart (a role back months later is still the same role). It reads as its latest
            // change, or with a kind picked its latest of that kind. An event with no ATS id
            // stands alone. The counters count roles that had that kind of change and, clicked,
            // narrow the rows to them (so the other counts stay visible).
            const byRole = new Map();
            for (const x of base) {
                const k = x.role || x;
                if (!byRole.has(k)) byRole.set(k, { key: k, xs: [], kinds: new Set() });
                const g = byRole.get(k);
                g.xs.push(x); g.kinds.add(x.kind);
            }
            const roleRows = [...byRole.values()];
            for (const g of roleRows) g.xs.sort((a, b) => b.ms - a.ms);
            const list = roleRows.filter(g => !flowKind || g.kinds.has(flowKind))
                .map(g => ({ ...(flowKind ? g.xs.find(x => x.kind === flowKind) : g.xs[0]), key: g.key, all: g.xs, kinds: g.kinds }));
            const winText = isSpan() ? (oneDay() ? `on ${spanLabel(flowWin)}` : `from ${spanLabel(flowWin).replace(" – ", " to ")}`)
                : flowWin === "24h" ? "in the last 24 hours" : "in the last 7 days";

            const toggleKind = k => { flowKind = flowKind === k ? "" : k; refreshFlowList(); };
            flowStats.replaceChildren(...FLOW_KINDS
                .filter(k => k !== "closed" || roleRows.some(g => g.kinds.has("closed")))
                .map(k => moveStat(roleRows.filter(g => g.kinds.has(k)).length, FLOW_LABEL[k], FLOW_COLOR[k], flowKind, toggleKind, k)));

            if (!list.length) {
                flowBody.replaceChildren(h("p", { class: "caption flow-empty" },
                    flowCo || flowQuery || flowKind ? `No matching changes ${winText}.` : `No changes ${winText}.`));
                return;
            }

            const kindChip = x => x.kind === "new" ? chip("opened", "new")
                : x.kind === "gone" ? h("span", { class: "chip closed", title: "closed and never came back" }, "gone")
                : x.kind === "closed" ? h("span", { class: "chip closed", title: "closed, but the role was reposted later" }, "closed")
                : eventChip(x.e);
            // one day needs only the clock time; a span adds the date, a rolling window says how long ago
            const when = x => oneDay() ? fmtStamp(x.e.date).slice(11)
                : isSpan() ? (st => `${fmtLong(st.slice(0, 10) + "T00:00:00Z").slice(0, -5)} ${st.slice(11)}`)(fmtStamp(x.e.date))   // date and time both in the active zone
                : `${relTime(x.e.date)} ${fmtStamp(x.e.date).slice(11)}`;
            // a row whose role has more than one event expands into the role's history (every id
            // it was posted under), the changes inside this window highlighted
            const rowOf = x => {
                const hist = x.role ? x.role.events : [];
                const can = hist.length > 1, open = can && flowHist.has(x.key);
                const flip = () => { flowHist.has(x.key) ? flowHist.delete(x.key) : flowHist.add(x.key); refreshFlowList(); };
                // the row's one count is ×N (times the role was published); what happened inside
                // the window is the highlight in the history, and the hover says it in words
                const n = x.all.length;
                const inWinText = n > 1 ? `\n${n} changes ${winText}: ${x.all.map(y => FLOW_LABEL[y.kind]).reverse().join(", ")}` : "";
                const row = h("li", { class: can ? "has-history" + (open ? " open" : "") : "" },
                    can ? rowToggle(open, `Show role history (${hist.length} events)`, flip) : h("span", { class: "row-toggle-gap" }),
                    kindChip(x),
                    x.kind !== "gone" && x.kind !== "closed" && safeUrl(x.e.url)
                        ? h("a", { class: "mf-role", href: safeUrl(x.e.url), target: "_blank", rel: "noopener" }, x.e.title)
                        : h("span", { class: "mf-role" }, x.e.title),
                    h("span", { class: "mf-loc", title: x.e.location || "" }, x.e.location || ""),
                    x.times > 1 && can
                        ? h("button", { class: "mf-times", title: (open ? "Hide history" : `put up ${x.times} times (#1 to #${x.times} in the history): show history`) + inWinText,
                            onclick: flip }, `×${x.times}`)
                        : h("span", { class: "mf-times", title: x.times > 1 ? `put up ${x.times} times${inWinText}` : inWinText.trim() }, x.times > 1 ? `×${x.times}` : ""),
                    h("span", { class: "mf-when", title: fmtStamp(x.e.date) }, when(x)));
                if (!open) return [row];
                // the inline slice starts at this window's newest change, so a day picked months
                // back shows its own events highlighted rather than the role's latest ones
                const marked = new Set(x.all.map(y => y.e));
                const from = Math.max(0, Math.min(hist.findIndex(e => marked.has(e)), hist.length - FLOW_HIST_ROWS));
                const shownHist = hist.slice(from, from + FLOW_HIST_ROWS);
                const newer = from, older = hist.length - from - shownHist.length;
                const more = [newer && `${newer} newer`, older && `${older} older`].filter(Boolean).join(" and ");
                return [row, h("li", { class: "mf-history" },
                    historyList(shownHist, true, labelOf(x.role), marked, x.live),
                    more ? h("a", { class: "mf-history-more", href: `#${x.cfg.slug}` },
                        `${more} event${newer + older === 1 ? "" : "s"} on the ${coName(x.cfg)} page`) : null)];
            };
            const tally = xs => h("span", { class: "flow-tally" }, FLOW_KINDS
                .map(k => [k, xs.filter(x => x.kinds.has(k)).length]).filter(p => p[1])
                .flatMap(([k, c], i) => [i ? " · " : "", h("b", { style: `color:${FLOW_COLOR[k]}` }, String(c)), ` ${FLOW_LABEL[k]}`]));

            // grouped by company (most changes first), each with its own breakdown; within a
            // company new, reposted, edited, gone, newest first inside each kind
            const byCo = new Map();
            for (const x of list) {
                if (!byCo.has(x.cfg.slug)) byCo.set(x.cfg.slug, { cfg: x.cfg, xs: [] });
                byCo.get(x.cfg.slug).xs.push(x);
            }
            const groups = [...byCo.values()].sort((a, b) => b.xs.length - a.xs.length || coName(a.cfg).localeCompare(coName(b.cfg)));
            flowBody.replaceChildren(h("ul", { class: "move-feed flow-day-list" }, groups.flatMap(g => {
                const xs = [...g.xs].sort((a, b) => FLOW_KINDS.indexOf(a.kind) - FLOW_KINDS.indexOf(b.kind) || b.ms - a.ms);
                const open = flowOpen.has(g.cfg.slug), shown = open ? xs : xs.slice(0, FLOW_GROUP_ROWS);
                const more = xs.length > FLOW_GROUP_ROWS
                    ? h("li", { class: "flow-more" }, h("button", { class: "mini-btn", onclick: () => {
                        if (open) flowOpen.delete(g.cfg.slug); else flowOpen.add(g.cfg.slug);
                        refreshFlowList();
                    } }, open ? "Show fewer" : `Show all ${xs.length}`))
                    : null;
                return [
                    h("li", { class: "flow-co" },
                        h("a", { href: `#${g.cfg.slug}`, title: `Open ${coName(g.cfg)}` }, coName(g.cfg)), tally(g.xs)),
                    ...shown.flatMap(rowOf),
                    more,
                ];
            })));
        }

        // ---- trend charts ----
        const charts = h("section", {},
            h("h2", {}, "Trends"),
            h("div", { class: "home-charts" },
                plainCard("Severity of all open roles", "how fresh or stale the whole watchlist reads",
                    p => p.replaceChildren(
                        h("div", { class: "sevbar-track" },
                            SEV.map(s => tot[s] ? h("span", { class: `sevbar-seg sev-${s}`, style: `flex:${tot[s]}`, title: `${tot[s]} ${s}` }) : null).filter(Boolean)),
                        h("div", { class: "sevbar-legend" },
                            SEV.map(s => h("span", { class: "sevbar-key", title: SEV_RULES[s] },
                                h("i", { class: `dot sev-${s}` }), h("b", {}, tot[s].toLocaleString("en-US")), " ", s)))))));

        // lead with the single most telling read: hardest hirer for its size + worst repost pressure
        const topHi = rows.filter(r => r.headcount).map(r => ({ cfg: r.cfg, per: r.jobs / r.headcount * 100 }))
            .sort((a, b) => b.per - a.per)[0];
        const topFl = rows.filter(r => r.sev.flagged).sort((a, b) => b.sev.flagged - a.sev.flagged)[0];
        // companies whose feed has gone quiet: at most one role in, several out, over 6 weeks
        const frozen = rows.filter(r => r.A.signal === "freeze");
        const repostRoles90 = rows.reduce((a, r) => a + r.A.repostRoles90, 0);   // roles, not repost events
        const openAll = rows.reduce((a, r) => a + r.jobs, 0);
        const ghostAll = rows.reduce((a, r) => a + r.A.ghost, 0);
        // the earliest first poll across the watchlist, as "July 2026"
        const since = rows.map(r => r.A.seed).filter(Boolean).sort()[0];
        const sinceText = since ? ` · watched since ${new Date(since).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}` : "";

        // hero: the question and how it is answered on the left, the answers as a column of
        // readouts on the right (a big figure, what it counts, and the company where it has one)
        const coLink = cfg => h("a", { href: `#${cfg.slug}`, title: `Open ${coName(cfg)}` }, coName(cfg));
        const fig = (value, unit, label, co, accent) => h("div", { class: "hero-fig" + (accent ? " accent" : "") },
            h("div", { class: "hero-fig-value" }, value, unit ? h("small", {}, unit) : null),
            h("div", { class: "hero-fig-label" }, label, co ? [" · ", ...[].concat(co)] : null));
        const figs = [
            fig(repostRoles90.toLocaleString("en-US"), "", "roles reposted in the last 90 days", null, true),
            fig(ghostAll.toLocaleString("en-US"), "", `ghost roles: open ${GHOST_DAYS}+ days, never moved`),
            topHi && fig(String(Math.round(topHi.per)), "open per 100 staff", "hiring hardest for its size", coLink(topHi.cfg)),
            topFl && fig(String(topFl.sev.flagged), "flagged", "most stale or reposted roles", coLink(topFl.cfg)),
            frozen.length && fig(String(frozen.length), "", frozen.length === 1
                ? "looks like a hiring freeze: hardly anything new in six weeks while roles keep closing"
                : "look like hiring freezes: hardly anything new in six weeks while roles keep closing",
                frozen.flatMap((r, i) => [i ? ", " : "", coLink(r.cfg)])),
        ].filter(Boolean);
        const hero = h("header", { class: "home-hero-lead" },
            h("div", { class: "home-hero-text" },
                h("p", { class: "kicker" }, `${rows.length} companies · ${openAll.toLocaleString("en-US")} open roles${sinceText}`),
                h("h1", {}, h("span", {}, "Who keeps ", h("em", {}, "reposting")), " ", h("span", {}, "the same jobs?")),
                h("p", { class: "hero-callout" },
                    "RepostWatch follows the public job feeds of space, Earth-observation and defence employers and logs every opening, ",
                    "closure, repost and in-place edit. A role that quietly reappears month after month, or lingers long after anyone ",
                    "meant to fill it, shows up here instead of blending in."),
                h("p", { class: "home-intro" },
                    "Public applicant-tracking feeds only, never LinkedIn or anything behind a login. Polled every few hours.")),
            h("div", { class: "hero-figs" }, figs));

        const league = h("section", {},
            h("div", { class: "home-cards-head" },
                h("h2", {}, "Company league"),
                h("span", { class: "caption" }, "every tracked company side by side; click a header to sort, a name to open it")),
            leagueTable(rows));

        // what changed lately comes first; the league is the slower, standing comparison
        app.replaceChildren(hero, flow, league, charts);
        for (const c of app.querySelectorAll(".pcard")) c._render();
    }

    function initTz() {
        const btn = document.getElementById("tz-toggle");
        if (!btn) return;
        const paint = () => { btn.textContent = tzMode === "utc" ? "UTC" : "Local"; };
        paint();
        btn.addEventListener("click", () => {
            tzMode = tzMode === "utc" ? "local" : "utc";
            store.set("rw-tz", tzMode);
            _fmtCache = {};              // active zone changed; drop the cached formatter
            paint();
            route();                     // re-render current view with the new zone
        });
    }

    async function init() {
        const [index, geo] = await Promise.all([
            fetchOk("data/index.json").then(r => r.json()),
            fetchOk("data/geocache.json").then(r => r.json()).catch(() => ({ locations: {} })),
        ]);
        companies = index.companies;
        polledAt = index.polled_at || null;
        geocache = geo;
        buildRail();          // persistent left company rail, built once; route() toggles the active chip
        initTz();
        addEventListener("hashchange", () => {
            resetLogState();
            route();
        });
        // charts size to their container, so a width change redraws them in place. No full
        // route(): that would rebuild the map and reset filters, paging and search focus.
        // Height-only resizes (a mobile keyboard opening) leave the charts alone.
        let rt = null, lastW = innerWidth;
        addEventListener("resize", () => {
            clearTimeout(rt);
            rt = setTimeout(() => {
                if (innerWidth === lastW) return;
                lastW = innerWidth;
                for (const n of document.querySelectorAll("#app .card, #app .pcard, #map")) n._render && n._render();
            }, 200);
        });
        await route();
    }

    init().catch(err => {
        document.getElementById("app").replaceChildren(
            h("p", { class: "caption" }, `Failed to load data/index.json: ${err.message}`));
    });
})();
