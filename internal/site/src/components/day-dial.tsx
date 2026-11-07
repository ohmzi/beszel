// Ohmz fork: the home screen's hero, after the Daybezel clock app. A 24-hour dial (00 at the top)
// shows the next day of scheduled maintenance: cream pills are timers due within 24 hours, the
// orange arc runs from "now" to the next one, the soft orange band is the daily maintenance window
// and the dashed inner arc is the evening change freeze. Beside it, the host's state and the
// upcoming timers as a timeline. Every-minute style timers are left off: they would be a solid ring.
import { Trans, useLingui } from "@lingui/react/macro"
import { memo, useEffect, useMemo, useState } from "react"
import { cn } from "@/lib/utils"
import { dotFor, useMaintenanceFile, when } from "@/lib/maintenance"

type Timer = { unit?: string; title?: string; last?: number | null; next?: number | null; schedule?: string }
type Routine = { timezone?: string; windows?: Record<string, string>; freeze?: Record<string, string> }
type Overview = {
	host?: string
	overall?: string
	headline?: string
	paused?: boolean
	counts?: Record<string, number>
}

// A timer that fires at least hourly is background noise on a day dial.
const FREQUENT_S = 3600
const DAY_S = 86400

// geometry, in SVG units; the viewBox is centred on C so HTML can overlay the face at 50%/50%
const C = 260
const R_OUTER = 205
const R_TRACK = 150
const TRACK_W = 40
const R_FACE = 118
const R_LABEL = 232
const VIEW = "-80 -60 680 640"
// phones: no outside labels (the timeline lists them), so crop to the ring
const VIEW_COMPACT = "38 38 444 444"

const hourOf = (ts: number) => {
	const d = new Date(ts * 1000)
	return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600
}
const angleOf = (hour: number) => (hour / 24) * 360 - 90
const polar = (r: number, deg: number): [number, number] => {
	const a = (deg * Math.PI) / 180
	return [C + r * Math.cos(a), C + r * Math.sin(a)]
}
/** A clockwise arc from a0 to a1 (degrees). */
function arc(r: number, a0: number, a1: number) {
	let sweep = (((a1 - a0) % 360) + 360) % 360
	if (sweep < 0.01) sweep = 359.99
	const [x0, y0] = polar(r, a0)
	const [x1, y1] = polar(r, a0 + sweep)
	return `M ${x0} ${y0} A ${r} ${r} 0 ${sweep > 180 ? 1 : 0} 1 ${x1} ${y1}`
}
const parseSpan = (s?: string): [number, number] | null => {
	const m = s?.match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/)
	if (!m) return null
	return [+m[1] + +m[2] / 60, +m[3] + +m[4] / 60]
}

const clock = (ts: number) =>
	new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
/** "Today", "Tomorrow", a weekday within the week, else a short date. */
const dayName = (ts: number, now: number) => {
	const day = (t: number) => {
		const d = new Date(t * 1000)
		return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
	}
	const diff = Math.round((day(ts) - day(now)) / DAY_S / 1000)
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
	if (diff <= 1) return rtf.format(diff, "day")
	const d = new Date(ts * 1000)
	return diff < 7
		? d.toLocaleDateString(undefined, { weekday: "short" })
		: d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}
export const countdown = (s: number) => {
	if (s < 60) return "<1m"
	const d = Math.floor(s / DAY_S)
	const h = Math.floor((s % DAY_S) / 3600)
	const m = Math.floor((s % 3600) / 60)
	if (d > 0) return h ? `${d}d ${h}h` : `${d}d`
	return h ? `${h}h ${m}m` : `${m}m`
}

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

type Mark = { key: string; title: string; ts: number; angle: number; schedule?: string }

/** Group marks that sit within `gap` degrees so their labels stack instead of colliding. */
function cluster<T extends { angle: number }>(items: T[], gap = 22): T[][] {
	const sorted = [...items].sort((a, b) => a.angle - b.angle)
	const out: T[][] = []
	for (const it of sorted) {
		const last = out.at(-1)
		if (last && it.angle - last[last.length - 1].angle < gap) last.push(it)
		else out.push([it])
	}
	// the dial wraps: merge the last group into the first if they meet across 00:00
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

const short = (s: string, n = 20) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const Dial = memo(function Dial({
	marks,
	next,
	now,
	window: win,
	freeze,
	compact,
}: {
	compact: boolean
	marks: Mark[]
	next: Mark | null
	now: number
	window: [number, number] | null
	freeze: [number, number] | null
}) {
	const { t } = useLingui()
	const nowAngle = angleOf(hourOf(now))
	const nextAngle = next ? next.angle : null
	const [nx, ny] = polar(R_OUTER, nowAngle)
	const [ex, ey] = nextAngle !== null ? polar(R_OUTER, nextAngle) : [0, 0]

	type Lbl = { angle: number; lines: { text: string; sub?: string; tone: "now" | "next" | "job" }[] }
	const labels: Lbl[] = [
		...marks.map((m) => ({
			angle: m.angle,
			lines: [{ text: short(m.title), sub: clock(m.ts), tone: (m === next ? "next" : "job") as "next" | "job" }],
		})),
		{ angle: nowAngle, lines: [{ text: t`Now`, sub: clock(now), tone: "now" as const }] },
	]
	const groups = compact
		? []
		: cluster(labels.map((l) => ({ ...l, angle: ((l.angle % 360) + 360) % 360 }))).map((g) => {
				// unwrap around 00:00 before averaging, so 23:30 and 00:30 centre on 00:00, not 12:00
				const base = g[0].angle
				const rel = g.map((l) => ((l.angle - base + 540) % 360) - 180)
				return {
					angle: base + rel.reduce((s, a) => s + a, 0) / g.length,
					lines: g.flatMap((l) => l.lines),
				}
			})

	return (
		<svg
			viewBox={compact ? VIEW_COMPACT : VIEW}
			className="w-full h-auto select-none"
			role="img"
			aria-label={t`24-hour maintenance dial`}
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

			{/* outer hairline + hour ticks */}
			<circle cx={C} cy={C} r={R_OUTER} fill="none" stroke="var(--dial-line)" strokeWidth="1" />
			{Array.from({ length: 24 }, (_, h) => {
				const [x, y] = polar(R_OUTER, angleOf(h))
				return <circle key={h} cx={x} cy={y} r={h % 3 === 0 ? 2.2 : 1.2} fill="var(--dial-line-strong)" />
			})}
			{Array.from({ length: 8 }, (_, i) => {
				const h = i * 3
				const [x, y] = polar(R_OUTER - 20, angleOf(h))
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

			{/* the bezel track */}
			<circle cx={C} cy={C} r={R_TRACK} fill="none" stroke="var(--dial-track)" strokeWidth={TRACK_W} />
			<circle
				cx={C}
				cy={C}
				r={R_TRACK - TRACK_W / 2 + 1}
				fill="none"
				stroke="var(--dial-line)"
				strokeWidth="1"
				opacity="0.6"
			/>

			{/* daily maintenance window */}
			{win && (
				<path
					d={arc(R_TRACK, angleOf(win[0]), angleOf(win[1]))}
					fill="none"
					stroke="var(--primary)"
					strokeOpacity="0.22"
					strokeWidth={TRACK_W - 6}
					strokeLinecap="round"
				>
					<title>{t`Daily maintenance window`}</title>
				</path>
			)}
			{/* evening change freeze */}
			{freeze && (
				<path
					d={arc(R_TRACK - TRACK_W / 2 - 9, angleOf(freeze[0]), angleOf(freeze[1]))}
					fill="none"
					stroke="var(--cream-strong)"
					strokeOpacity="0.55"
					strokeWidth="2"
					strokeDasharray="2 6"
					strokeLinecap="round"
				>
					<title>{t`Change freeze`}</title>
				</path>
			)}

			{/* face */}
			<circle cx={C} cy={C} r={R_FACE} fill="url(#dd-face)" />
			<circle cx={C} cy={C} r={R_FACE} fill="none" stroke="var(--dial-line)" strokeWidth="1" />

			{/* progress: now -> next */}
			{nextAngle !== null && (
				<path
					d={arc(R_OUTER, nowAngle, nextAngle)}
					fill="none"
					stroke="var(--primary)"
					strokeWidth="5"
					strokeLinecap="round"
					filter="url(#dd-glow)"
				/>
			)}

			{/* now tick */}
			<line
				x1={polar(R_OUTER - 10, nowAngle)[0]}
				y1={polar(R_OUTER - 10, nowAngle)[1]}
				x2={polar(R_OUTER + 10, nowAngle)[0]}
				y2={polar(R_OUTER + 10, nowAngle)[1]}
				stroke="var(--foreground)"
				strokeWidth="2"
				strokeLinecap="round"
			/>
			<circle cx={nx} cy={ny} r="4" fill="var(--primary)" />

			{/* job pills */}
			{marks.map((m) => {
				const [x, y] = polar(R_TRACK, m.angle)
				const isNext = m === next
				return (
					<g key={m.key} transform={`translate(${x} ${y}) rotate(${m.angle + 90})`}>
						<title>{`${m.title} · ${clock(m.ts)}${m.schedule ? ` · ${m.schedule}` : ""}`}</title>
						{isNext && (
							<rect
								x="-17"
								y="-21"
								width="34"
								height="42"
								rx="17"
								fill="var(--primary)"
								opacity="0.35"
								filter="url(#dd-glow)"
							/>
						)}
						<rect
							x="-13"
							y="-17"
							width="26"
							height="34"
							rx="13"
							fill="url(#dd-pill)"
							filter="url(#dd-shadow)"
							stroke={isNext ? "var(--primary)" : "none"}
							strokeWidth="2"
						/>
					</g>
				)
			})}

			{/* the next one: a glowing knob where the arc lands */}
			{nextAngle !== null && (
				<>
					<circle cx={ex} cy={ey} r="13" fill="var(--primary)" opacity="0.35" className="bezel-pulse" />
					<circle cx={ex} cy={ey} r="8" fill="var(--primary)" filter="url(#dd-glow)" />
				</>
			)}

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
								<tspan
									x={x}
									className={cn(
										l.tone === "now"
											? "fill-foreground font-medium"
											: l.tone === "next"
												? "fill-primary font-medium"
												: "fill-foreground/85"
									)}
								>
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

export const DayDial = memo(function DayDial() {
	const { t } = useLingui()
	const schedule = useMaintenanceFile<{ timers?: Timer[] }>("schedule.json")
	const routine = useMaintenanceFile<Routine>("routine.json")
	const overview = useMaintenanceFile<Overview>("overview.json")
	const now = useNow()
	const compact = useCompact()

	const { marks, upcoming, frequent } = useMemo(() => {
		const timers = schedule?.timers ?? []
		const isFrequent = (x: Timer) => !!x.last && !!x.next && x.next - x.last < FREQUENT_S
		const future = timers
			.filter((x) => typeof x.next === "number" && x.next > now - 60 && !isFrequent(x))
			.sort((a, b) => (a.next ?? 0) - (b.next ?? 0))
		const marks: Mark[] = future
			.filter((x) => (x.next ?? 0) - now < DAY_S)
			.map((x) => ({
				key: x.unit ?? x.title ?? String(x.next),
				title: x.title ?? x.unit ?? "",
				ts: x.next as number,
				angle: angleOf(hourOf(x.next as number)),
				schedule: x.schedule,
			}))
		const frequent = timers.filter((x) => isFrequent(x) || (x.next == null && /every/i.test(x.schedule ?? "")))
		return { marks, upcoming: future.slice(0, 6), frequent }
	}, [schedule, now])

	const next = marks[0] ?? null
	const win = parseSpan(routine?.windows?.daily)
	const freeze = parseSpan(routine?.freeze?.evenings)
	const firstUp = upcoming[0]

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
						: overall
							? overall
							: "…"
	const counts = overview?.counts ?? {}

	if (!schedule && !overview) return null

	return (
		<section className="surface border border-border/60 bg-card mb-6 overflow-hidden relative">
			{/* a warm bloom behind the dial, like light falling on the bezel */}
			<div
				aria-hidden="true"
				className="pointer-events-none absolute -top-40 left-1/4 size-[36rem] rounded-full bg-primary/10 blur-3xl dark:bg-primary/[0.07]"
			/>
			<div className="relative grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] gap-2 lg:gap-6 p-4 sm:p-6">
				{/* dial */}
				<div className="relative mx-auto w-full max-w-[40rem] self-center">
					<Dial marks={marks} next={next} now={now} window={win} freeze={freeze} compact={compact} />
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
						<div className="text-center -mt-1">
							{firstUp?.next ? (
								<>
									<div className="eyebrow !tracking-[0.3em] text-[0.6rem] sm:text-[0.7rem]">
										<Trans>Next</Trans>
									</div>
									<div className="mt-1 text-sm sm:text-base font-medium max-w-[9rem] sm:max-w-[11rem] truncate mx-auto">
										{firstUp.title}
									</div>
									<div className="numeral text-[2.6rem] sm:text-6xl leading-none my-1 sm:my-2">
										{clock(firstUp.next)}
									</div>
									<div className="text-sm sm:text-base">
										<Trans>in</Trans> {countdown(firstUp.next - now)}
									</div>
									<div className="text-[0.7rem] sm:text-xs text-muted-foreground mt-0.5 max-w-[9rem] sm:max-w-[11rem] truncate mx-auto">
										{firstUp.schedule}
									</div>
								</>
							) : (
								<div className="eyebrow">
									<Trans>Nothing scheduled</Trans>
								</div>
							)}
						</div>
					</div>
				</div>

				{/* status + timeline */}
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
						{(["ok", "info", "warn", "crit", "error"] as const)
							.filter((k) => counts[k])
							.map((k) => (
								<span
									key={k}
									className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/40 px-3 py-1 text-xs"
								>
									<span className={cn("block size-1.5 rounded-full", dotFor(k))} />
									<span className="tabular-nums font-medium">{counts[k]}</span>
									<span className="text-muted-foreground">{k}</span>
								</span>
							))}
					</div>

					<div className="eyebrow mt-8 mb-1">
						<Trans>Coming up</Trans>
					</div>
					<ol>
						{upcoming.map((x, i) => (
							<li
								key={x.unit ?? i}
								className="grid grid-cols-[auto_4.25rem_minmax(0,1fr)_auto] sm:grid-cols-[auto_5.5rem_minmax(0,1fr)_auto] items-center gap-x-3 sm:gap-x-4 py-3 border-b border-border/40 last:border-0"
							>
								<span
									className={cn(
										"block size-3 rounded-full",
										i === 0 ? "bg-primary shadow-[0_0_12px_var(--glow)]" : "bg-cream"
									)}
								/>
								<span className="leading-none whitespace-nowrap">
									<span
										className={cn(
											"block numeral text-xl sm:text-[1.7rem]",
											i === 0 ? "text-foreground" : "text-foreground/80"
										)}
									>
										{x.next ? clock(x.next) : "-"}
									</span>
									{x.next ? (
										<span className="block mt-1 text-[0.65rem] uppercase tracking-[0.16em] text-muted-foreground">
											{dayName(x.next, now)}
										</span>
									) : null}
								</span>
								<span className="min-w-0">
									<span className="block truncate text-sm sm:text-base font-medium">{x.title}</span>
									<span className="block truncate text-xs text-muted-foreground">
										{x.schedule}
										{x.last ? ` · ${t`last`} ${when(x.last)}` : ""}
									</span>
								</span>
								<span className="text-xs sm:text-sm text-muted-foreground tabular-nums whitespace-nowrap">
									{x.next ? countdown(x.next - now) : ""}
								</span>
							</li>
						))}
						{!upcoming.length ? (
							<li className="py-3 text-sm text-muted-foreground">
								<Trans>No timers due.</Trans>
							</li>
						) : null}
					</ol>
					{frequent.length ? (
						<p className="text-xs text-muted-foreground mt-3">
							<Trans>Always running:</Trans> {frequent.map((x) => x.title).join(" · ")}
						</p>
					) : null}

					{/* legend */}
					<div className="flex flex-wrap gap-x-5 gap-y-1.5 mt-5 text-xs text-muted-foreground">
						<span className="inline-flex items-center gap-2">
							<span className="block h-3 w-2 rounded-full bg-cream" />
							<Trans>Scheduled job</Trans>
						</span>
						<span className="inline-flex items-center gap-2">
							<span className="block h-1 w-4 rounded-full bg-primary shadow-[0_0_8px_var(--glow)]" />
							<Trans>Until next</Trans>
						</span>
						{win ? (
							<span className="inline-flex items-center gap-2">
								<span className="block h-2.5 w-4 rounded-full bg-primary/25" />
								<Trans>Maintenance window</Trans> {routine?.windows?.daily}
							</span>
						) : null}
						{freeze ? (
							<span className="inline-flex items-center gap-2">
								<span className="block w-4 border-t-2 border-dashed border-cream-strong/70" />
								<Trans>Change freeze</Trans> {routine?.freeze?.evenings}
							</span>
						) : null}
					</div>
				</div>
			</div>
		</section>
	)
})
