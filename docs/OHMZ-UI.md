# Ohmz UI: the "bezel" skin and the 24-hour home dial

The look of OhmzMaintainer and how its home screen works. The skin is modelled on the Daybezel clock
app: warm near-black, one glowing orange accent, cream highlights and big thin numerals. The home
screen opens on a clock-face dial of the last 24 hours. For the overall fork architecture see
`docs/OHMZ-REDESIGN.md`.

There are two parts:

1. **The skin.** It is theme-wide, so every page picks it up.
2. **The day dial.** It is the home screen hero (`internal/site/src/components/day-dial.tsx`).

---

## 1. Reading the home screen

### The dial: the last 24 hours on a clock

The ring is a 24-hour clock with **00 at the top, 06 right, 12 bottom and 18 left**. It holds the
*past* day, so every mark sits at the time of day it happened. The pulsing orange dot and the white
tick are **now**, where today meets yesterday. Clockwise from now runs yesterday, coming back round
to today.

| Mark | Meaning |
|---|---|
| **Wide red band** on the ring | A **serious** problem (sev1 incident) was open during that time |
| **Thin amber band** | A **moderate** problem (sev2) was open |
| **Faint blue sliver** | A **minor** notice (sev3). Drawn but not listed; most are network-watch noise |
| **Cream pill** on the ring | **Auto-fix stepped in**, e.g. restarted a service. Hover for what it did and how long the service was down |
| **Hollow pill** | The **host rebooted** |
| **Violet line** just outside the ring | A **load spike** from the pressure ladder (memory / IO / CPU / GPU stall) |
| **Bars** around the outer edge | **CPU use per hour**. The busiest hours turn orange. Hover for the hour's CPU temperature |
| **Glowing orange arc** on the rim | The **healthy streak**: from the end of the last serious or moderate problem up to now. It is absent while one is open |

Severity sets the band width on purpose. A fresh serious outage reads louder than a moderate problem
that has been open for days. Where problems overlap, the worse one is drawn on top. Labels outside
the ring name the auto-fixes, the reboot and "Now". Marks that sit close together share one stacked
label.

### The centre: is anything broken right now?

- **Problem open** (red): the worst open serious or moderate problem, how long it has been open
  (big numerals) and when it started. "N problems open" when there is more than one. The worst is
  sev1 before sev2, then the oldest.
- **Healthy for** (calm): how long since the last serious or moderate problem ended, and the time it
  ended. "No serious problems" if none is on record.

### The side panel

- **Host · timezone** and the engine's overall status in words: *All clear*, *Needs a look*,
  *Trouble* or *Paused*. Under it are the headline and the check counts (critical, warnings, notes,
  checks ok); the counts link to **Checks**.
- **The day in numbers:** auto-fixes, problems (serious + moderate), load spikes and the CPU
  temperature peak, all over the last 24 h.
- **What happened:** a newest-first log of the six latest events:
  - a serious or moderate problem starting, marked *ongoing* in red while still open
  - a long problem **cleared** inside the window, with how long it lasted
  - auto-fixes, with what was done
  - reboots
  - load spikes, with which pressure dimension and how they ended
- **Footer line:**
  - **+N minor notices**, linking to Incidents
  - **alerts sent**
  - **alerts failed to send**, in red when non-zero. This means notifications are not reaching you
  - the **next scheduled maintenance** job and its countdown
- **Legend:** what each mark on the dial means.

### A worked example (2026-11-07, 10:52)

- The ring was red from yesterday 10:51 to 01:49, then amber to 08:50, then red again to now. Three
  problems explain this:
  - the serious *Crash guard* problem ran 6 d 18 h and cleared at 01:49
  - a moderate *Container health* problem has been open for 59 h
  - the serious *Monitoring probes* outage started at 08:50
- The centre therefore read **Problem open · Monitoring probes · 2h 1m · since 08:50**, and there
  was no orange streak arc.
- There were pills at 00:05 and 01:48 (Immaculaterr, Saved posts and Transmission restarted) and at
  08:49 (Cloudflare tunnel restarted). A hollow pill at 08:46 marks the reboot.
- Violet lines at ~01:20 (a 2 h 20 m IO spike) and at 08:50 (20 m) were load spikes. Both resolved
  by themselves.
- The footer showed *24 alerts sent* and *37 alerts failed to send*.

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
| `notifications.json` (`counts["24h"].sent` / `.failed`) | Alerts sent / failed |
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
  in the list. `sev3` is drawn faintly and only counted.
- **Healthy streak:** none while a serious problem is open. Otherwise it starts at the latest end of
  any serious incident on record, or at the start of the window if there is none.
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
| `internal/site/src/components/routes/home.tsx` | Mounts `<DayDial />` above the system detail (one system) or the systems table (several) |
| `internal/site/src/lib/maintenance.ts` | `useMaintenanceFile`, `dotFor` (status dots, now with a soft glow), `when`, `dur`, `bytes` |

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
- An incident left open for days colours the whole ring. That is accurate, but it hides the shape of
  the day until the incident is resolved or acknowledged away.
- Minor (sev3) notices are only counted, not listed. Use **Incidents** for them.
