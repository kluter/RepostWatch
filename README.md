# RepostWatch

Job postings that keep getting reposted over and over are a pet peeve of mine. So I built this little tool that keeps me up to date on the companies that I find interesting. RepostWatch shows me how fresh each posting really is.

The way a company treats its job posts: 
- how often they recycle them, 
- how long roles sit open, 
- whether they quietly republish the same thing for months, 

says a lot about what's actually going on inside. RepostWatch is my window into that.

## How it works

Four times a day, a GitHub Action runs [bot/poll.py](bot/poll.py), which pulls each company's public job feed and compares it against the previous snapshot. Anything that opened, closed, got republished or was edited gets logged, and the new history is committed straight back to the repo. GitHub Pages then serves a static dashboard that reads all of that right in the browser.

No server, no database. Just the data and a page to look at it.

Every change lands in the history as one of a handful of events:

| event | what it means |
|---|---|
| `opened` | a new role showed up in the feed |
| `closed` | a role that was listed is gone |
| `republished` | HR put the role back up. The `mechanism` says how: `same_job_id` (unlisted, then relisted), `published_at_changed` (publish date refreshed while listed) or `new_job_id` (closed, then reposted under a new id with the same title and location) |
| `edited` | same posting, changed in place: title, location, workplace type or description (`changes` lists what) |
| `initialized` | the role was already listed when I started tracking |
| `headcount_manual` | a headcount number I entered by hand |
| `noted_manual` | a role I saw before tracking began, with the date I first saw it |

The two manual events are written by small helper scripts, so the lines stay well-formed:

```bash
python bot/add_headcount.py iceye 720 --source revelio
python bot/add_note.py iceye --title "Role title" --location Berlin --first-seen 2026-02-01 --source linkedin_observation
```

## Reading the dashboard

**Reposts.** Any time HR touches a listing to put it back in front of people, it counts as a repost, even when the id and the job stay the same. The dashboard names the three `mechanism` values in plain words:

| dashboard | mechanism |
|---|---|
| relisted | `same_job_id` |
| refreshed | `published_at_changed` |
| new id | `new_job_id` |

**Age** runs from the earliest date a role is known: its first publish date, the first time the role was seen under any id, or a manual note. A repost never resets the clock.

**Severity** of an open role:

| severity | rule |
|---|---|
| fresh | under 45 days, no reposts |
| aging | 1 repost or 45+ days |
| stale | 2 reposts or 90+ days |
| flagged | 3+ reposts or 120+ days |

**Ghost roles** have been listed for 120+ days without ever closing or being reposted. They're often a standing talent-pipeline ad rather than a live vacancy.

**Signal** sums up a company's hiring over the last weeks:
- **hiring freeze?** At most one role came in over 6 weeks while several closed.
- **shrinking / growing.** Net change over 30 days of at least 3 roles, or 10% of open roles, whichever is bigger.
- **steady.** Openings and closures roughly balance.
- **new.** Tracked for less than 6 weeks, too early to judge.

## Adding a company

Add an entry to [companies.yaml](companies.yaml). The comment at the top lists every field. Supported job boards: Ashby, Greenhouse, Recruitee, Personio, Teamtailor, Workable and Lever. Pushing the change starts a poll right away, so the company shows up within minutes.

Put its logo at `assets/companies/{slug}.png`, or set `logo:` for an SVG or another file name. Use a transparent background: every logo is rendered as a white silhouette. `logo_invert: false` shows the file as it is, colours included.

## Layout

```
index.html, js/, css/      the dashboard (GitHub Pages serves the repo root)
assets/                    fonts, map geometry, logos; everything is self-hosted
data/{slug}/               per company: current_state.json (latest snapshot) and events.jsonl (full history)
data/index.json            list of tracked companies, for the dashboard
bot/                       poll.py and the two helpers
companies.yaml             what to track
.github/workflows/         the polling schedule
```

## Notes

- **Remote** means fully remote. Hybrid roles are not counted as remote: they still bind you to an office.
- A feed that suddenly lists zero jobs is only believed after 3 empty polls in a row; until then the dashboard shows the feed as "empty n/3".
- Never run `bot/poll.py` against this repo's own `data/` while the bot owns it. `events.jsonl` merges with git's union strategy, so a local poll and the bot's poll would both land, and every event they share would be logged twice. Test in a scratch copy.

## Credits

Fonts: [Barlow](https://github.com/jpt/barlow) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), both under the SIL Open Font License. Map: [Natural Earth](https://www.naturalearthdata.com/), public domain.
