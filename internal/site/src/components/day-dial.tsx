// Ohmz fork: the home screen's hero, after the Daybezel clock app — "the last 24 hours" at a glance.
// The dial is a 24-hour clock (00 at the top) holding the past day, so every mark sits at the time
// it happened and "now" is the seam where today meets yesterday:
//   - the ring: when something was actually broken (red = sev1, amber = sev2, faint blue = minor)
//   - violet inner line: load spikes (the pressure ladder)
//   - cream pills: each time auto-fix stepped in; a hollow pill is a host reboot
//   - bars around the edge: CPU use per hour
//   - orange arc: how long the host has been healthy (no sev1/sev2 problem), ending at now
// The centre answers the first question — is anything broken right now, and for how long — and the
// side lists what happened, newest first. Minor (sev3) notices are drawn faintly but not listed.
import { Trans, useLingui } from "@lingui/react/macro"
import { memo, useEffect, useMemo, useState } from "react"
import { getPagePath } from "@nanostores/router"
import { $router, Link } from "@/components/router"
import { cn } from "@/lib/utils"
import { dotFor, dur, useMaintenanceFile, when } from "@/lib/maintenance"

type Incident = {
	id?: string
	title?: string
	severity?: string
	status?: string
	since?: number
	duration_s?: number
	summary?: string
}
type FixEvent = { t?: number; service?: string; down_s?: number; actions?: string[]; ok?: boolean }
type Spike = {
	t?: number
	end?: number | null
	duration_s?: number
	peak_level?: number
	dims?: Record<string, number>
	outcome?: string
}
type Timer = { unit?: string; title?: string; last?: number | null; next?: number | null; schedule?: string }
type Overview = {
	generated_at?: number
	host?: string
	overall?: string
	headline?: string
	paused?: boolean
	uptime_s?: number
	counts?: Record<string, number>
}

const DAY_S = 86400
const FREQUENT_S = 3600
const SERIOUS = new Set(["sev1", "sev2"])
const isOpen = (i: Incident) => i.status !== "resolved" && i.status !== "closed"

// geometry, in SVG units; the viewBox is centred on C so HTML can overlay the face at 50%/50%
const C = 260
const R_OUTER = 205
const R_TRACK = 150
const TRACK_W = 40
const R_SPIKE = R_TRACK + TRACK_W / 2 + 9
const R_FACE = 118
const R_LABEL = 252
const BAR_MAX = 24
const VIEW = "-110 -120 740 760"
// phones: no outside labels (the list below has them), so crop to the ring and its bars
const VIEW_COMPACT = "22 22 476 476"

const SEV_COLOR: Record<string, string> = { sev1: "#ef4444", sev2: "#f59e0b", sev3: "#60a5fa" }
const SPIKE_COLOR = "#a78bfa"

const hourOf = (ts: number) => {
	const d = new Date(ts * 1000)
	return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600
}
const angleAt = (ts: number) => (hourOf(ts) / 24) * 360 - 90
const polar = (r: number, deg: number): [number, number] => {
	const a = (deg * Math.PI) / 180
	return [C + r * Math.cos(a), C + r * Math.sin(a)]
}
/** A clockwise arc covering the time span [t0, t1] (already clipped to the last 24 h). */
function arcSpan(r: number, t0: number, t1: number) {
	const sweep = Math.min(359.9, Math.max(0.6, ((t1 - t0) / DAY_S) * 360))
	const a0 = angleAt(t0)
	const [x0, y0] = polar(r, a0)
	const [x1, y1] = polar(r, a0 + sweep)
	return `M ${x0} ${y0} A ${r} ${r} 0 ${sweep > 180 ? 1 : 0} 1 ${x1} ${y1}`
}

const clock = (ts: number) =>
	new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const span = (s: number) => {
	if (s < 60) return "<1m"
	const d = Math.floor(s / DAY_S)
	const h = Math.floor((s % DAY_S) / 3600)
	const m = Math.floor((s % 3600) / 60)
	if (d > 0) return h ? `${d}d ${h}h` : `${d}d`
	return h ? `${h}h ${m}m` : `${m}m`
}
const short = (s: string, n = 22) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function useCompact(query = "(max-width: 639px)") {
	const [m, setM] = useState(() => window.matchMedia(query).matches)
	useEffect(() => {
		const mq = window.matchMedia(query)
		const on = () => setM(mq.matches)
		mq.addEventListener("change", on)
		return () => mq.removeEventListener("change", on)
	}, [query])
	return m
}

function useNow(stepMs = 20000) {
	const [now, setNow] = useState(() => Date.now() / 1000)
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now() / 1000), stepMs)
		return () => clearInterval(t)
	}, [stepMs])
	return now
}

/** Group items within `gap` degrees so their labels stack instead of colliding (wraps at 00:00). */
function cluster<T extends { angle: number }>(items: T[], gap = 30): T[][] {
	const sorted = [...items].sort((a, b) => a.angle - b.angle)
	const out: T[][] = []
	for (const it of sorted) {
		const last = out.at(-1)
		if (last && it.angle - last[last.length - 1].angle < gap) last.push(it)
		else out.push([it])
	}
	if (out.length > 1) {
		const first = out[0]
		const last = out[out.length - 1]
		if (first[0].angle + 360 - last[last.length - 1].angle < gap) {
			out[0] = [...last, ...first]
			out.pop()
		}
	}
	return out
}

type Span = {
	key: string
	t0: number
	t1: number
	color: string
	title: string
	open?: boolean
	sev?: string
	/** began before the 24 h window: drawn on the thin inner line, not the main ring */
	carried?: boolean
	began?: number
}
type Pin = { key: string; ts: number; kind: "fix" | "reboot"; title: string; detail: string }
type Hour = { t: number; cpu: number; temp: number | null }
type DayModel = {
	start: number
	incidents: Span[]
	spikes: Span[]
	pins: Pin[]
	hours: Hour[]
	healthySince: number | null
	/** serious problems open now that began inside the window */
	open: Incident[]
	/** serious problems open now that were carried over from earlier days */
	carriedOpen: Incident[]
}

const Dial = memo(function Dial({ m, now, compact }: { m: DayModel; now: number; compact: boolean }) {
	const { t } = useLingui()
	const nowAngle = angleAt(now)
	const [nx, ny] = polar(R_OUTER, nowAngle)
	const cpuMax = Math.max(20, ...m.hours.map((h) => h.cpu))

	type Line = { text: string; sub: string; tone: "now" | "job" }
	const labels: { angle: number; lines: Line[] }[] = [
		...m.pins.map((p) => ({
			angle: angleAt(p.ts),
			lines: [{ text: short(p.title), sub: clock(p.ts), tone: "job" as const }],
		})),
		{ angle: nowAngle, lines: [{ text: t`Now`, sub: clock(now), tone: "now" as const }] },
	]
	const groups = compact
		? []
		: cluster(labels.map((l) => ({ ...l, angle: ((l.angle % 360) + 360) % 360 }))).map((g) => {
				// unwrap around 00:00 before averaging, so 23:30 and 00:30 centre on 00:00, not 12:00
				const base = g[0].angle
				const rel = g.map((l) => ((l.angle - base + 540) % 360) - 180)
				return { angle: base + rel.reduce((s, a) => s + a, 0) / g.length, lines: g.flatMap((l) => l.lines) }
			})

	return (
		<svg
			viewBox={compact ? VIEW_COMPACT : VIEW}
			className="w-full h-auto select-none"
			role="img"
			aria-label={t`The last 24 hours on a clock`}
		>
			<defs>
				<radialGradient id="dd-face" cx="50%" cy="30%" r="75%">
					<stop offset="0%" stopColor="var(--dial-face-hi)" />
					<stop offset="100%" stopColor="var(--dial-face)" />
				</radialGradient>
				<linearGradient id="dd-pill" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor="#fff2da" />
					<stop offset="100%" stopColor="#e6c38f" />
				</linearGradient>
				<filter id="dd-glow" x="-50%" y="-50%" width="200%" height="200%">
					<feGaussianBlur stdDeviation="5" result="b" />
					<feMerge>
						<feMergeNode in="b" />
						<feMergeNode in="SourceGraphic" />
					</feMerge>
				</filter>
				<filter id="dd-shadow" x="-50%" y="-50%" width="200%" height="200%">
					<feDropShadow dx="0" dy="4" stdDeviation="4" floodColor="#000" floodOpacity="0.45" />
				</filter>
			</defs>

			{/* CPU per hour: bars outward from the rim */}
			{m.hours.map((h) => {
				const a = angleAt(h.t + 1800)
				const len = 3 + (BAR_MAX * h.cpu) / cpuMax
				const [x0, y0] = polar(R_OUTER + 5, a)
				const [x1, y1] = polar(R_OUTER + 5 + len, a)
				const hot = h.cpu >= cpuMax * 0.8 && h.cpu >= 25
				return (
					<line
						key={h.t}
						x1={x0}
						y1={y0}
						x2={x1}
						y2={y1}
						stroke={hot ? "var(--primary)" : "var(--cream-strong)"}
						strokeOpacity={hot ? 0.9 : 0.45}
						strokeWidth="7"
						strokeLinecap="round"
					>
						<title>
							{`${clock(h.t)}–${clock(h.t + 3600)} · CPU ${h.cpu.toFixed(0)}%${h.temp != null ? ` · ${h.temp.toFixed(0)}°C` : ""}`}
						</title>
					</line>
				)
			})}

			{/* rim + hour numbers */}
			<circle cx={C} cy={C} r={R_OUTER} fill="none" stroke="var(--dial-line)" strokeWidth="1" />
			{Array.from({ length: 8 }, (_, i) => {
				const h = i * 3
				const [x, y] = polar(R_OUTER - 18, (h / 24) * 360 - 90)
				return (
					<text
						key={h}
						x={x}
						y={y}
						textAnchor="middle"
						dominantBaseline="central"
						className="fill-muted-foreground"
						fontSize="12"
						opacity="0.7"
					>
						{String(h).padStart(2, "0")}
					</text>
				)
			})}

			{/* the track, then when things were broken */}
			<circle cx={C} cy={C} r={R_TRACK} fill="none" stroke="var(--dial-track)" strokeWidth={TRACK_W} />
			{m.incidents
				.filter((s) => !s.carried)
				.sort((a, b) => (b.sev ?? "").localeCompare(a.sev ?? ""))
				.map((s) => (
					<path
						key={s.key}
						d={arcSpan(R_TRACK, s.t0, s.t1)}
						fill="none"
						stroke={s.color}
						strokeOpacity={s.sev === "sev3" ? 0.3 : s.sev === "sev2" ? 0.7 : 0.9}
						strokeWidth={s.sev === "sev1" ? TRACK_W - 6 : s.sev === "sev2" ? TRACK_W - 22 : TRACK_W - 30}
						strokeLinecap="butt"
					>
						<title>{`${s.title} · ${clock(s.t0)}–${s.open ? t`now` : clock(s.t1)} (${span(s.t1 - s.t0)})`}</title>
					</path>
				))}

			{/* load spikes */}
			{m.spikes.map((s) => (
				<path
					key={s.key}
					d={arcSpan(R_SPIKE, s.t0, s.t1)}
					fill="none"
					stroke={SPIKE_COLOR}
					strokeWidth="4"
					strokeLinecap="round"
				>
					<title>{s.title}</title>
				</path>
			))}

			{/* face */}
			<circle cx={C} cy={C} r={R_FACE} fill="url(#dd-face)" />
			<circle cx={C} cy={C} r={R_FACE} fill="none" stroke="var(--dial-line)" strokeWidth="1" />

			{/* carried over from earlier days: thin inner lanes, one per problem, so a problem that has
			    been open for days does not paint over the shape of today */}
			{m.incidents
				.filter((s) => s.carried)
				.map((s, k) => (
					<path
						key={`c-${s.key}`}
						d={arcSpan(R_TRACK - TRACK_W / 2 - 5 - k * 5, s.t0, s.t1)}
						fill="none"
						stroke={s.color}
						strokeOpacity="0.85"
						strokeWidth="3"
						strokeLinecap="round"
					>
						<title>
							{`${s.title} · ${t`open since`} ${new Date((s.began ?? s.t0) * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}${s.open ? "" : ` · ${t`cleared`} ${clock(s.t1)}`}`}
						</title>
					</path>
				))}

			{/* healthy streak: from the last serious problem up to now */}
			{m.healthySince !== null && (
				<path
					d={arcSpan(R_OUTER, Math.max(m.healthySince, m.start), now)}
					fill="none"
					stroke="var(--primary)"
					strokeWidth="4"
					strokeLinecap="round"
					filter="url(#dd-glow)"
				>
					<title>{t`Healthy since ${clock(m.healthySince)}`}</title>
				</path>
			)}

			{/* auto-fixes and reboots */}
			{m.pins.map((p) => {
				const a = angleAt(p.ts)
				const [x, y] = polar(R_TRACK, a)
				return (
					<g key={p.key} transform={`translate(${x} ${y}) rotate(${a + 90})`}>
						<title>{`${p.title} · ${clock(p.ts)} · ${p.detail}`}</title>
						<rect
							x="-11"
							y="-15"
							width="22"
							height="30"
							rx="11"
							fill={p.kind === "reboot" ? "var(--dial-face)" : "url(#dd-pill)"}
							stroke={p.kind === "reboot" ? "var(--cream-strong)" : "none"}
							strokeWidth="2.5"
							filter="url(#dd-shadow)"
						/>
					</g>
				)
			})}

			{/* now: where today meets yesterday */}
			<line
				x1={polar(R_TRACK - TRACK_W / 2 - 4, nowAngle)[0]}
				y1={polar(R_TRACK - TRACK_W / 2 - 4, nowAngle)[1]}
				x2={polar(R_OUTER + 8, nowAngle)[0]}
				y2={polar(R_OUTER + 8, nowAngle)[1]}
				stroke="var(--foreground)"
				strokeWidth="2"
				strokeLinecap="round"
			/>
			<circle cx={nx} cy={ny} r="12" fill="var(--primary)" opacity="0.35" className="bezel-pulse" />
			<circle cx={nx} cy={ny} r="6" fill="var(--primary)" filter="url(#dd-glow)" />

			{/* labels outside the ring */}
			{groups.map((g, i) => {
				const [x, y] = polar(R_LABEL, g.angle)
				const dx = x - C
				const anchor = dx > 24 ? "start" : dx < -24 ? "end" : "middle"
				// stack the block away from the ring: above it at the top, below it at the bottom
				const lineH = 36
				const h = g.lines.length * lineH
				const s = (y - C) / R_LABEL
				const top = y - h / 2 + (s * h) / 2 + (s < -0.7 ? -4 : s > 0.7 ? 4 : 0)
				return (
					<g key={i}>
						{g.lines.map((l, j) => (
							<text key={j} x={x} y={top + j * lineH + 15} textAnchor={anchor} fontSize="15">
								<tspan x={x} className={cn(l.tone === "now" ? "fill-foreground font-medium" : "fill-foreground/85")}>
									{l.text}
								</tspan>
								<tspan x={x} dy="1.2em" className="fill-muted-foreground tabular-nums" fontSize="13">
									{l.sub}
								</tspan>
							</text>
						))}
					</g>
				)
			})}
		</svg>
	)
})

type Row = { key: string; ts: number; dot: string; title: string; sub: string; right: string; bad?: boolean }

export const DayDial = memo(function DayDial() {
	const { t } = useLingui()
	const incFile = useMaintenanceFile<{ open?: Incident[]; recent?: Incident[] }>("incidents.json")
	const autofix = useMaintenanceFile<{ events?: FixEvent[] }>("autofix.json")
	const pressure = useMaintenanceFile<{ spikes?: Spike[] }>("pressure.json")
	const metrics = useMaintenanceFile<{ series?: Record<string, (number | null)[]> }>("metrics.json")
	const notes = useMaintenanceFile<{
		counts?: Record<string, Record<string, number>>
		legs?: Record<string, { broken?: boolean }>
		recent?: { ts?: number; skipped?: string }[]
	}>("notifications.json")
	const schedule = useMaintenanceFile<{ timers?: Timer[] }>("schedule.json")
	const routine = useMaintenanceFile<{ timezone?: string }>("routine.json")
	const overview = useMaintenanceFile<Overview>("overview.json")
	const now = useNow()
	const compact = useCompact()

	const m: DayModel = useMemo(() => {
		const start = now - DAY_S
		const seen = new Set<string>()
		const all = [...(incFile?.open ?? []), ...(incFile?.recent ?? [])].filter((i) => {
			const k = i.id ?? `${i.title}${i.since}`
			if (seen.has(k)) return false
			seen.add(k)
			return typeof i.since === "number"
		})
		const endOf = (i: Incident) => (isOpen(i) ? now : (i.since as number) + (i.duration_s ?? 0))

		const incidents: Span[] = all
			.filter((i) => endOf(i) > start)
			.map((i) => ({
				key: i.id ?? String(i.since),
				t0: Math.max(i.since as number, start),
				t1: Math.min(endOf(i), now),
				color: SEV_COLOR[i.severity ?? ""] ?? SEV_COLOR.sev3,
				title: i.title ?? "",
				open: isOpen(i),
				sev: i.severity,
				carried: (i.since as number) < start,
				began: i.since as number,
			}))
			// a carried-over minor notice is noise; only serious ones earn the inner line
			.filter((sp) => !sp.carried || SERIOUS.has(sp.sev ?? ""))

		const spikes: Span[] = (pressure?.spikes ?? [])
			.filter((s) => typeof s.t === "number")
			.map((s) => {
				const t1 = s.end ?? (s.duration_s ? (s.t as number) + s.duration_s : now)
				const dims = Object.entries(s.dims ?? {})
					.filter(([, v]) => v > 0)
					.map(([k]) => k)
				return {
					key: String(s.t),
					t0: Math.max(s.t as number, start),
					t1: Math.min(t1, now),
					color: SPIKE_COLOR,
					title: `${t`Load spike`}${dims.length ? ` (${dims.join(", ")})` : ""} · ${span(t1 - (s.t as number))} · ${s.outcome ?? ""}`,
				}
			})
			.filter((s) => s.t1 > start)

		const pins: Pin[] = (autofix?.events ?? [])
			.filter((e) => typeof e.t === "number" && (e.t as number) > start)
			.map((e, i) => ({
				key: `f${e.t}${i}`,
				ts: e.t as number,
				kind: "fix" as const,
				title: `${t`Fixed`} ${e.service ?? ""}`,
				detail: `${(e.actions ?? []).join(", ")}${e.down_s ? ` · ${t`down`} ${dur(e.down_s)}` : ""}`,
			}))
		const bootAt = overview?.uptime_s && overview.generated_at ? overview.generated_at - overview.uptime_s : null
		if (bootAt && bootAt > start) {
			pins.push({ key: "boot", ts: bootAt, kind: "reboot", title: t`Rebooted`, detail: t`host started` })
		}

		const s = metrics?.series ?? {}
		const ts = s.t ?? []
		const hours: Hour[] = ts
			.map((h, i) => ({
				t: h as number,
				cpu: (s.cpu_pct?.[i] as number) ?? 0,
				temp: (s.cpu_temp?.[i] as number) ?? null,
			}))
			.filter((h) => typeof h.t === "number" && h.t + 3600 > start && h.t < now)

		const serious = all.filter((i) => SERIOUS.has(i.severity ?? ""))
		const bySeverity = (a: Incident, b: Incident) =>
			(a.severity ?? "").localeCompare(b.severity ?? "") || (a.since ?? 0) - (b.since ?? 0)
		const carriedNow = (i: Incident) => isOpen(i) && (i.since ?? now) < start
		const open = serious.filter((i) => isOpen(i) && !carriedNow(i)).sort(bySeverity)
		const carriedOpen = serious.filter(carriedNow).sort(bySeverity)
		// the streak counts days without a NEW serious problem: one still open from earlier days does
		// not hold it at zero forever (it is called out separately), but one that ended does reset it
		const lastEnd = serious
			.filter((i) => !carriedNow(i))
			.reduce<number | null>((mx, i) => Math.max(mx ?? 0, endOf(i)), null)
		// with no serious incident on record, the streak runs back to the start of the data we hold
		const healthySince = open.length ? null : (lastEnd ?? start)

		return { start, incidents, spikes, pins, hours, healthySince, open, carriedOpen }
	}, [incFile, autofix, pressure, metrics, overview, now, t])

	const rows: Row[] = useMemo(() => {
		const out: Row[] = []
		const all = [...(incFile?.open ?? []), ...(incFile?.recent ?? [])]
		const seen = new Set<string>()
		for (const i of all) {
			const k = i.id ?? `${i.title}${i.since}`
			if (seen.has(k) || i.severity === "sev3" || !i.since) continue
			seen.add(k)
			// a serious problem that began before the window but cleared inside it is news too
			const end = i.since + (i.duration_s ?? 0)
			if (i.since < m.start) {
				if (!isOpen(i) && end > m.start) {
					out.push({
						key: `${k}-end`,
						ts: end,
						dot: "ok",
						title: `${i.title ?? ""} ${t`cleared`}`,
						sub: i.summary ?? "",
						right: `${t`lasted`} ${span(i.duration_s ?? 0)}`,
					})
				}
				continue
			}
			out.push({
				key: k,
				ts: i.since,
				dot: i.severity === "sev1" ? "crit" : "warn",
				title: i.title ?? "",
				sub: i.summary ?? "",
				right: isOpen(i) ? t`ongoing` : span(i.duration_s ?? 0),
				bad: isOpen(i),
			})
		}
		for (const p of m.pins) {
			out.push({
				key: p.key,
				ts: p.ts,
				dot: p.kind === "reboot" ? "reboot" : "fix",
				title: p.title,
				sub: p.detail,
				right: "",
			})
		}
		for (const s of pressure?.spikes ?? []) {
			if (!s.t || s.t < m.start) continue
			const dims = Object.entries(s.dims ?? {})
				.filter(([, v]) => v > 0)
				.map(([k]) => k)
			out.push({
				key: `s${s.t}`,
				ts: s.t,
				dot: "spike",
				title: `${t`Load spike`}${dims.length ? ` · ${dims.join(", ")}` : ""}`,
				sub: s.outcome ?? "",
				right: span((s.end ?? now) - s.t),
			})
		}
		return out.sort((a, b) => b.ts - a.ts)
	}, [incFile, pressure, m, now, t])

	const minor = m.incidents.filter((s) => s.sev === "sev3").length
	const alerts = notes?.counts?.["24h"]?.sent ?? 0
	// "failed" in the counts also includes alerts skipped on purpose (budget, quiet hours), so it is
	// not a delivery failure; a broken channel is legs[].broken, and the budget skips are listed apart
	const alertsHeld = (notes?.recent ?? []).filter((r) => r.ts && now - r.ts <= DAY_S && r.skipped === "budget").length
	const brokenLegs = Object.entries(notes?.legs ?? {})
		.filter(([, l]) => l.broken)
		.map(([k]) => k)
	const tempPeak = m.hours.reduce<number | null>((mx, h) => (h.temp != null ? Math.max(mx ?? 0, h.temp) : mx), null)
	const nextJob = (schedule?.timers ?? [])
		.filter((x) => x.next && x.next > now && !(x.last && x.next - x.last < FREQUENT_S))
		.sort((a, b) => (a.next ?? 0) - (b.next ?? 0))[0]

	const overall = overview?.overall ?? ""
	const statusWord =
		overview?.paused === true
			? t`Paused`
			: overall === "ok"
				? t`All clear`
				: overall === "warn"
					? t`Needs a look`
					: overall === "crit"
						? t`Trouble`
						: overall || "…"
	const counts = overview?.counts ?? {}
	const worst = m.open[0]

	if (!incFile && !overview) return null

	return (
		<section className="surface border border-border/60 bg-card mb-6 overflow-hidden relative">
			<div
				aria-hidden="true"
				className="pointer-events-none absolute -top-40 left-1/4 size-[36rem] rounded-full bg-primary/10 blur-3xl dark:bg-primary/[0.07]"
			/>
			<div className="relative grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] gap-2 lg:gap-6 p-4 sm:p-6">
				{/* dial */}
				<div className="self-center mx-auto w-full max-w-[40rem]">
					<div className="eyebrow text-center mb-1">
						<Trans>The last 24 hours</Trans>
					</div>
					<div className="relative">
						<Dial m={m} now={now} compact={compact} />
						<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
							<div className="text-center max-w-[10rem] sm:max-w-[12rem]">
								{worst ? (
									<>
										<div className="eyebrow !tracking-[0.25em] text-[0.6rem] sm:text-[0.7rem] !text-red-400">
											{m.open.length > 1 ? t`${m.open.length} problems open` : t`Problem open`}
										</div>
										<div className="mt-1 text-sm sm:text-base font-medium truncate">{worst.title}</div>
										<div className="numeral text-[2.4rem] sm:text-6xl leading-none my-1 sm:my-2">
											{span(now - (worst.since ?? now))}
										</div>
										<div className="text-xs sm:text-sm text-muted-foreground">
											<Trans>since</Trans> {clock(worst.since ?? now)}
										</div>
									</>
								) : (
									<>
										<div
											className={cn(
												"eyebrow !tracking-[0.25em] text-[0.6rem] sm:text-[0.7rem]",
												m.carriedOpen.length && "!text-amber-400"
											)}
										>
											{m.carriedOpen.length ? <Trans>No new problems for</Trans> : <Trans>Healthy for</Trans>}
										</div>
										<div className="numeral text-[2.4rem] sm:text-6xl leading-none my-1 sm:my-2">
											{span(now - (m.healthySince ?? now))}
										</div>
										<div className="text-xs sm:text-sm text-muted-foreground">
											{m.healthySince && now - m.healthySince < DAY_S ? (
												<>
													<Trans>since</Trans> {clock(m.healthySince)}
												</>
											) : (
												<Trans>no serious problems</Trans>
											)}
										</div>
										{m.carriedOpen.length ? (
											<div className="mt-1 text-xs text-amber-400/90">
												{m.carriedOpen.length === 1
													? t`1 long-running problem still open`
													: t`${m.carriedOpen.length} long-running problems still open`}
											</div>
										) : null}
									</>
								)}
							</div>
						</div>
					</div>
				</div>

				{/* status + what happened */}
				<div className="min-w-0 flex flex-col justify-center">
					<div className="eyebrow mb-2">
						{overview?.host ?? t`This host`}
						{routine?.timezone ? ` · ${routine.timezone}` : ""}
					</div>
					<div className="flex items-center gap-3">
						<span className={cn("block size-3 rounded-full shrink-0", dotFor(overview?.paused ? "paused" : overall))} />
						<h1 className="page-title">{statusWord}</h1>
					</div>
					{overview?.headline ? <p className="text-sm text-muted-foreground mt-2">{overview.headline}</p> : null}
					<div className="flex flex-wrap gap-2 mt-4">
						{(["crit", "warn", "info", "ok"] as const)
							.filter((k) => counts[k])
							.map((k) => (
								<Link
									key={k}
									href={getPagePath($router, "checks")}
									className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/40 px-3 py-1 text-xs hover:border-primary/50"
								>
									<span className={cn("block size-1.5 rounded-full", dotFor(k))} />
									<span className="tabular-nums font-medium">{counts[k]}</span>
									<span className="text-muted-foreground">
										{k === "ok" ? t`checks ok` : k === "warn" ? t`warnings` : k === "crit" ? t`critical` : t`notes`}
									</span>
								</Link>
							))}
					</div>

					{/* the day in numbers */}
					<div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-6">
						{[
							[t`Auto-fixes`, String(m.pins.filter((p) => p.kind === "fix").length)],
							[t`New problems`, String(m.incidents.filter((s) => !s.carried && SERIOUS.has(s.sev ?? "")).length)],
							[t`Load spikes`, String(m.spikes.length)],
							[
								tempPeak != null ? t`CPU temp peak` : t`Alerts sent`,
								tempPeak != null ? `${tempPeak.toFixed(0)}°` : String(alerts),
							],
						].map(([label, value]) => (
							<div key={label} className="rounded-xl border border-border/60 bg-background/30 px-3 py-2">
								<div className="numeral text-2xl leading-tight">{value}</div>
								<div className="text-[0.65rem] uppercase tracking-[0.14em] text-muted-foreground">{label}</div>
							</div>
						))}
					</div>

					<div className="eyebrow mt-7 mb-1">
						<Trans>What happened</Trans>
					</div>
					<ol>
						{rows.slice(0, 6).map((r) => (
							<li
								key={r.key}
								className="grid grid-cols-[auto_3.75rem_minmax(0,1fr)_auto] sm:grid-cols-[auto_4.5rem_minmax(0,1fr)_auto] items-center gap-x-3 sm:gap-x-4 py-2.5 border-b border-border/40 last:border-0"
							>
								<span
									className={cn(
										"block size-3 rounded-full",
										r.dot === "fix" && "bg-cream",
										r.dot === "reboot" && "border-2 border-cream-strong",
										r.dot === "spike" && "bg-violet-400 shadow-[0_0_10px_-1px] shadow-violet-400/70",
										r.dot !== "fix" && r.dot !== "reboot" && r.dot !== "spike" && dotFor(r.dot)
									)}
								/>
								<span className="leading-none whitespace-nowrap">
									<span className="block numeral text-xl sm:text-2xl">{clock(r.ts)}</span>
									<span className="block mt-1 text-[0.65rem] text-muted-foreground">{when(r.ts)}</span>
								</span>
								<span className="min-w-0">
									<span className={cn("block truncate text-sm sm:text-base font-medium", r.bad && "text-red-400")}>
										{r.title}
									</span>
									<span className="block truncate text-xs text-muted-foreground">{r.sub}</span>
								</span>
								<span
									className={cn(
										"text-xs sm:text-sm tabular-nums whitespace-nowrap",
										r.bad ? "text-red-400" : "text-muted-foreground"
									)}
								>
									{r.right}
								</span>
							</li>
						))}
						{!rows.length ? (
							<li className="py-3 text-sm text-muted-foreground">
								<Trans>A quiet day: nothing broke and nothing needed fixing.</Trans>
							</li>
						) : null}
					</ol>
					<div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-xs text-muted-foreground">
						{minor ? (
							<Link href={getPagePath($router, "incidents")} className="hover:text-foreground">
								+{minor} <Trans>minor notices</Trans> →
							</Link>
						) : null}
						{alerts ? (
							<span>
								{alerts} <Trans>alerts sent</Trans>
							</span>
						) : null}
						{alertsHeld ? (
							<span className="text-amber-400">
								{alertsHeld} <Trans>held back by the daily budget</Trans>
							</span>
						) : null}
						{brokenLegs.length ? (
							<span className="text-red-400">
								<Trans>Delivery failing:</Trans> {brokenLegs.join(", ")}
							</span>
						) : null}
						{nextJob?.next ? (
							<span>
								<Trans>Next maintenance:</Trans> {nextJob.title} · {clock(nextJob.next)} ({t`in`}{" "}
								{span(nextJob.next - now)})
							</span>
						) : null}
					</div>

					{/* legend: what each mark on the dial means */}
					<div className="grid sm:grid-cols-2 gap-x-5 gap-y-1.5 mt-5 pt-4 border-t border-border/40 text-xs text-muted-foreground">
						<span className="inline-flex items-center gap-2">
							<span className="block h-2.5 w-4 rounded-sm bg-red-500/85" />
							<span className="block h-1.5 w-4 rounded-sm bg-amber-500/80" />
							<Trans>A problem that started in these 24 h (serious / moderate)</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-3 w-2 rounded-full bg-cream" />
							<Trans>Auto-fix stepped in</Trans>
							<span className="block h-3 w-2 rounded-full border-2 border-cream-strong ms-1" />
							<Trans>reboot</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-1 w-4 rounded-full bg-violet-400" />
							<Trans>Load spike</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-1 w-4 rounded-full bg-primary shadow-[0_0_8px_var(--glow)]" />
							<Trans>Healthy streak, up to now</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-3 w-1.5 rounded-full bg-cream-strong/50" />
							<Trans>CPU use each hour (hover for temperature)</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-1.5 w-4 rounded-full bg-blue-400/40" />
							<Trans>Minor notice</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-0.5 w-4 rounded-full bg-amber-500" />
							<Trans>Thin inner line: a problem carried over from earlier days</Trans>
						</span>
					</div>
				</div>
			</div>
		</section>
	)
})
