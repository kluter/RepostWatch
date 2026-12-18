# RepostWatch

**Live dashboard: [kluter.github.io/RepostWatch](https://kluter.github.io/RepostWatch/)**

Job postings that keep getting reposted over and over are a pet peeve of mine. So I built this little tool that keeps me up to date on the companies that I find interesting. RepostWatch shows me how fresh each posting really is.

The way a company treats its job posts: 
- how often they recycle them, 
- how long roles sit open, 
- whether they quietly repost the same thing for months, 

says a lot about what's actually going on inside. RepostWatch is my window into that.

## How it works

Four times a day, a GitHub Action runs [bot/poll.py](bot/poll.py), which pulls each company's public job feed and compares it against the previous snapshot. Anything that opened, closed, got reposted or was edited gets logged, and the new history is committed straight back to the repo. GitHub Pages then serves a static dashboard that reads all of that right in the browser.

No server, no database. Just the data and a page to look at it.

Every change lands in the history as one of a handful of events:

| event | what it means |
|---|---|
| `opened` | a new role showed up in the feed |
| `closed` | a role that was listed is gone |
| `republished` | HR reposted the role. The `mechanism` says how: `same_job_id` (unlisted, then relisted), `published_at_changed` (publish date refreshed while listed) or `new_job_id` (closed, then reposted under a new id with the same title and location) |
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

## What it can't see

The numbers are what the feeds show, nothing more. Repost counts are a floor, not a ceiling.

- **Only changes between polls.** Feeds are read four times a day, so a role taken down and put back within a few hours never shows.
- **Only public applicant-tracking feeds.** Never LinkedIn, job boards or anything behind a login.
- **A role reposted under a new id is only matched by its title and location.** If HR renames it at the same time, it counts as a brand-new role.
- **Refreshes only where the feed's date moves.** Personio and Lever publish a creation date only, so a refreshed posting there looks unchanged.