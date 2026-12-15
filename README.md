# RepostWatch

Job postings that keep getting reposted over and over are a pet peeve of mine. So I built this little tool that keeps me up to date on the companies that I find interesting. RepostWatch shows me how fresh each posting really is.

The way a company treats its job posts: 
- how often they recycle them, 
- how long roles sit open, 
- whether they quietly republish the same thing for months, 

says a lot about what's actually going on inside. RepostWatch is my window into that.

## How it works

Every few hours, a GitHub Action runs [poll.py](poll.py), which pulls each company's public job feed and compares it against the previous snapshot. Anything that opened, closed, got republished or was edited gets logged, and the new history is committed straight back to the repo. GitHub Pages then serves a static dashboard that reads all of that right in the browser.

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
python add_headcount.py iceye 720 --source revelio
python add_note.py iceye --title "Role title" --location Berlin --first-seen 2026-02-01 --source linkedin_observation
```

## Notes

- **Remote** means fully remote. Hybrid roles are not counted as remote: they still bind you to an office.
- A feed that suddenly lists zero jobs is only believed after 3 empty polls in a row; until then the dashboard shows the feed as "empty n/3".
- Never run `poll.py` against this repo's own `data/` while the bot owns it. `events.jsonl` merges with git's union strategy, so a local poll and the bot's poll would both land, and every event they share would be logged twice. Test in a scratch copy.
