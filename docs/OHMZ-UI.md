# Ohmz UI: the "bezel" skin and the 24-hour home dial

The look of OhmzMaintainer and how its home screen works. The skin is modelled on the Daybezel clock
app: warm near-black, one glowing orange accent, cream highlights and big thin numerals. The home
screen opens on a clock-face dial of the last 24 hours. For the overall fork architecture see
`docs/OHMZ-REDESIGN.md`.

There are three parts:

1. **The skin.** It is theme-wide, so every page picks it up.
2. **The "Needs you" card.** The home screen's to-do list
   (`internal/site/src/components/needs-you.tsx`).
3. **The day dial.** The home screen hero (`internal/site/src/components/day-dial.tsx`).

---

## 1. Reading the home screen

### "Needs you": what to deal with

The first panel lists the few things that need a person, worst first. Each item has a plain sentence,
the engine's own hint on what to do (after →), how long it has been going on, and a link to the page
where it is handled. The order is:

1. **The engine has stopped reporting.** Nothing has been published for 15 minutes, so everything
   else on the page is stale. Links to Pipeline health.
2. **An alert channel is not getting through.** The last SMS or email delivery failed
   (`legs[].broken`), so you may not be paged.
3. **Open serious problems** (sev1 red, sev2 amber). New ones come first, then ones carried over from
   earlier days, marked "still open". Each includes the engine's cause hint.
4. **Alerts held back today.** The daily alert budget ran out, so later alerts were logged but not
   sent. Also shows how many pages are still queued.
5. **Auto-fix gave up on, or is holding, a service.**
6. **Security warnings**, folded into one item.

The first four items show; "Show N more" reveals the rest. When the list is empty the panel shrinks to
one line: *Nothing needs you right now.*

There is no Acknowledge button on purpose. The engine only lets minor (sev3) incidents be
acknowledged, and those never appear here. Serious ones must be fixed, not silenced.

### The dial: the last 24 hours on a clock

The ring is a 24-hour clock with **00 at the top, 06 right, 12 bottom and 18 left**. It holds the
*past* day, so every mark sits at the time of day it happened. The pulsing orange dot and the white
tick are **now**, where today meets yesterday. Clockwise from now runs yesterday, coming back round
to today.

| Mark | Meaning |
|---|---|
| **Wide red band** on the ring | A **serious** problem (sev1) that **started in these 24 h** was open during that time |
| **Thin amber band** | A **moderate** problem (sev2) that started in these 24 h was open |
| **Faint blue sliver** | A **minor** notice (sev3). Drawn but not listed; most are network-watch noise |
| **Thin coloured line** just inside the ring | A serious or moderate problem **carried over from earlier days**, in its severity colour. One line per problem. It ends where the problem cleared, or runs to now if it is still open |
| **Cream pill** on the ring | **Auto-fix stepped in**, e.g. restarted a service. Hover for what it did and how long the service was down |
| **Hollow pill** | The **host rebooted** |
| **Violet line** just outside the ring | A **load spike** from the pressure ladder (memory / IO / CPU / GPU stall) |
| **Bars** around the outer edge | **CPU use per hour**. The busiest hours turn orange. Hover for the hour's CPU temperature |
| **Glowing orange arc** on the rim | The **healthy streak**: from the end of the last serious or moderate problem up to now. It is absent while one is open |

Severity sets the band width on purpose. Where problems overlap, the worse one is drawn on top.
Problems carried over from earlier days get the thin inner line instead of the main ring. Otherwise
one problem left open for days would paint the whole ring and hide the shape of today. Labels outside
the ring name the auto-fixes, the reboot and "Now". Marks that sit close together share one stacked
label.

### The centre: is anything broken right now?

- **Problem open** (red): the worst open serious or moderate problem, how long it has been open
  (big numerals) and when it started. "N problems open" when there is more than one. The worst is
  sev1 before sev2, then the oldest.
- **Healthy for** (calm): how long since the last serious or moderate problem ended, and the time it
  ended. "No serious problems" if none is on record.
- **No new problems for** (amber): as above, while a problem carried over from earlier days is still
  open. The line under it says how many such problems are still open. They are listed in Needs you.

### The side panel

- **Host · timezone** and the engine's overall status in words: *All clear*, *Needs a look*,
  *Trouble* or *Paused*. Under it are the headline and the check counts (critical, warnings, notes,
  checks ok); the counts link to **Checks**.
- **The day in numbers:** auto-fixes, **new** problems (serious + moderate that started in the
  window), load spikes and the CPU temperature peak, all over the last 24 h.
- **What happened:** a newest-first log of the six latest events:
  - a serious or moderate problem starting, marked *ongoing* in red while still open
  - a long problem **cleared** inside the window, with how long it lasted
  - auto-fixes, with what was done
  - reboots
  - load spikes, with which pressure dimension and how they ended
- **Footer line:**
  - **+N minor notices**, linking to Incidents
  - **alerts sent**
  - **held back by the daily budget** (amber): alerts the budget stopped, from `recent[].skipped == "budget"`
  - **Delivery failing: sms/email** (red), only when a channel's last delivery failed
  - the **next scheduled maintenance** job and its countdown

  The engine's `counts["24h"].failed` is **not** used. It counts every alert that was not delivered,
  including ones skipped on purpose (budget, quiet hours), so it overstates real failures.
- **Legend:** what each mark on the dial means.

### A worked example (2026-11-07, 12:55)

- **Needs you** listed four items:
  - *Monitoring probes* (sev1, 4 h): two probes down
  - *Container health: still open* (sev2, 3 days)
  - *39 alerts held back today* (budget of 8, 3 pages queued)
  - *3 security warnings* (21 updates pending, docker-ce behind, 9 images over a year old)
- **The main ring** was red only from 08:50, which is today's probe outage. Two thin inner lines
  showed what was carried over: amber all day (Container health, open since Wednesday) and red until
  01:49 (Crash guard, which cleared after 6 d 18 h).
- **The centre** read *Problem open · Monitoring probes · 4h 5m · since 08:50*.
- **Pills** sat at 00:05, 01:48 and 08:49 (auto-fixes), with a hollow pill at 08:46 (reboot).
  **Violet lines** marked two IO spikes that resolved by themselves.
- **The footer** read *24 alerts sent · 39 held back by the daily budget*. No channel was failing.

---

## 2. How the dial works

### Data sources

Everything comes from the maintenance engine's published JSON (`/var/lib/homelab-maint/public/`).
The hub's allowlisted `/api/beszel/maintenance/file?name=…` proxy serves each file, and
`useMaintenanceFile` re-fetches it every **30 s**. The dial redraws its clock every **20 s**.
Nothing is written; the dial is read-only.

| File | Used for |
|---|---|
| `incidents.json` (`open` + `recent`, deduped by `id`) | Problem bands, the centre, the healthy streak, "What happened" problem and cleared rows, minor-notice count |
| `autofix.json` (`events`) | Cream pills and auto-fix rows |
| `pressure.json` (`spikes`) | Violet spike lines and spike rows |
| `metrics.json` (`series.t`, `cpu_pct`, `cpu_temp`, hourly) | CPU bars and the temperature peak |
| `overview.json` | Status word, headline, check counts; `generated_at − uptime_s` gives the reboot time |
| `notifications.json` (`counts["24h"].sent`, `recent[].skipped`, `legs[].broken`, `waiting.pages`) | Alerts sent, held back by budget, failing channels, queued pages |
| `autofix.json` (`services[].state`) | Needs you: services auto-fix gave up on or holds |
| `security.json` (`findings`) | Needs you: security warnings |
| `schedule.json` (`timers`) | "Next maintenance" (skips timers that fire more than hourly) |
| `routine.json` (`timezone`) | The timezone shown next to the host name |

### Rules

- **Window:** `now − 24 h` to `now`. Any span that overlaps the window is clipped to it.
- **Clock mapping:** a timestamp's angle is its local time of day (`hour / 24 × 360°`, 00 at the
  top). This uses the **browser's** timezone, so it assumes you view from the host's timezone
  (America/Toronto).
- **Open problem:** an incident whose `status` is not `resolved` or `closed`. Its span ends at now.
  A resolved incident ends at `since + duration_s`.
- **Serious** means `sev1` or `sev2`. Only these break the healthy streak, take the centre or appear
  in the lists. `sev3` is drawn faintly and only counted.
- **Carried over** means the incident began before the window (`since < now − 24 h`). It is drawn on
  the inner lines, not the main ring. Carried-over sev3 is not drawn at all.
- **Healthy streak:** none while a serious problem that *started in the window* is open. Otherwise
  it starts at the latest end of any serious incident on record, ignoring carried-over problems that
  are still open, or at the start of the window if there is none. A carried-over problem that cleared
  does reset the streak.
- **CPU bars:** each bar's length is scaled to the day's busiest hour, with a floor of 20 % so a
  quiet day stays flat. A bar is orange when it is ≥ 80 % of that maximum *and* ≥ 25 % CPU.
- **Labels:** marks within 30° of each other are grouped, with groups wrapping across 00:00, and
  stacked away from the ring.
- **Phones (< 640 px):** the dial drops its outside labels (the list carries them) and crops to the
  ring. The panel stacks under the dial.

### Code map

| File | What |
|---|---|
| `internal/site/src/components/day-dial.tsx` | The whole hero: data model (`DayModel`), SVG `Dial`, centre, side panel, legend. Geometry constants (`R_OUTER`, `R_TRACK`, `TRACK_W`, `R_LABEL`, `VIEW`, `VIEW_COMPACT`), colours (`SEV_COLOR`, `SPIKE_COLOR`), `SERIOUS` and `FREQUENT_S` are at the top |
| `internal/site/src/components/needs-you.tsx` | The Needs you card. `useNeeds()` builds the list, so it can be reused elsewhere |
| `internal/site/src/components/routes/home.tsx` | Mounts `<NeedsYou />` then `<DayDial />` above the system detail (one system) or the systems table (several) |
| `internal/site/src/lib/maintenance.ts` | `useMaintenanceFile`, `dotFor` (status dots, now with a soft glow), `when`, `dur`, `bytes` |

`useMaintenanceFile` passes `requestKey: null` to PocketBase. Without it, PocketBase auto-cancels a
request when the same URL is requested again before the first finishes. Two components reading the
same file then cancel each other on every poll: the Needs you card silently never loaded until this
was fixed.

---

## 3. The skin

### Palette (`internal/site/src/index.css`)

| Token | Dark | Light | Role |
|---|---|---|---|
| `--background` | `#0b0907` | `#f5f0e8` | Page. A warm radial glow (`--page-glow`) falls from the top |
| `--card` | `#15120f` | `#fffaf2` | Panels |
| `--primary` | `#ff8a2b` | `#d9661a` | The one accent: active nav, focus, "now", the healthy arc, primary buttons |
| `--cream` / `--cream-strong` | `#f3dcb6` | `#e9cfa6` / `#c79a5c` | Scheduled and auto-fix marks, the active tab |
| `--muted-foreground` | `#a3978a` | `#6e6457` | Secondary text |
| `--dial-*` | | | Dial track, face and hairlines |
| `--surface-*`, `--glow` | | | Panel gradient, top highlight, shadow and orange glow |

Status keeps its own colours (green / blue / amber / red). Orange never means "bad".

### Utilities

- **`surface`:** the raised panel, with a faint top-lit gradient, hairline top highlight, long soft
  shadow and `--radius-xl`. Every `rounded-lg` or `rounded-xl` element with `bg-card` gets it
  automatically, so existing cards and tiles on every page picked it up without edits.
- **`page-title`:** big, thin page headings.
- **`eyebrow`:** small spaced capitals for section labels, in the style of the dial's "NEXT".
- **`numeral`:** thin, tabular figures for big readouts (tile values, times, countdowns).
- **`bezel-pulse`:** the slow pulse on "now". It is off under `prefers-reduced-motion`.

### Shared components changed

- **Card:** uses `surface`, and titles are medium weight.
- **Table:** page-level tables (`<Table stack>`) sit in a `surface` panel. Headers are small spaced
  capitals and row hover is a faint orange wash.
- **Button:** pill-shaped. The primary button has a soft orange glow.
- **Tabs:** a pill track, with the active tab in cream.
- **Navbar:** frosted glass. The current section glows orange with a ring.
- **Pages:** headings use `page-title` or `eyebrow`, and tile values use `numeral`.

### Adding a new page in the style

- Wrap blocks in `rounded-lg border border-border bg-card` (or use `<Card>`); the surface comes for
  free.
- Title the page with `<h1 className="page-title mb-1.5">`, label sections with
  `<h2 className="eyebrow mt-10 mb-3">`, and put big numbers in `numeral`.
- Use `<Table stack>` for page tables. It becomes a panel on desktop and stacked cards on phones.
- Use `dotFor(state)` for status dots.

---

## 4. Build and deploy

```bash
cd internal/site && npm run build        # also runs lingui extract/compile (the .po files change)
cd ../.. && go build -o ./build/beszel_linux_amd64 -ldflags "-w -s" ./internal/cmd/hub
sudo systemctl restart beszel-hub        # serves the embedded build on 127.0.0.1:8088
```

The site is embedded in the hub binary, so a UI change only goes live after a hub rebuild and
restart. To roll back the UI, restore the previous binary (the pre-redesign one is kept as
`build/beszel_linux_amd64.bak`) and restart `beszel-hub`.

To preview without signing in, run `npx vite` in `internal/site`. Stub `/api/**` in the browser
(fake auth record, empty collections) and serve copies of the published JSON for
`/api/beszel/maintenance/file`. This is how the screenshots were checked.

## 5. Known limits

- Times are drawn in the **viewer's** timezone, not `routine.json`'s.
- `metrics.json` is hourly, so CPU bars are hour averages. A short burst shows in the load-spike line
  rather than the bars.
- Minor (sev3) notices are only counted, not listed. Use **Incidents** for them.
