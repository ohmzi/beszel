import { Trans } from "@lingui/react/macro"
import { memo } from "react"
import { FooterRepoLink } from "@/components/footer-repo-link"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { bytes, dotFor, dur, useMaintenanceFile, when } from "@/lib/maintenance"

type Action = { ts?: number; task?: string; action?: string; target?: string; bytes?: number; outcome?: string }
type Step = { task?: string; title?: string; class?: string; mode?: string; state?: string }
type Cadence = { name?: string; cadence?: string; window?: string; counts?: Record<string, number>; steps?: Step[] }
type Journal = { ts?: number; title?: string; detail?: string }
type AutofixService = {
	name?: string
	state?: string
	down_s?: number
	detail?: string
	last_action?: string
	attempts_1h?: number
	hold?: { reason?: string; since?: number; by?: string } | null
}
type AutofixEvent = { t?: number; service?: string; causes?: string[]; actions?: string[]; ok?: boolean }
type Autofix = {
	generated_at?: number
	paused?: boolean
	max_attempts_per_hour?: number
	services?: AutofixService[]
	events?: AutofixEvent[]
}
type SecurityFinding = { severity?: string; check?: string; title?: string; detail?: string }
type SecurityRoute = { host?: string; expect?: string | null; got?: string }
type Security = {
	generated_at?: number
	level?: string
	counts?: Record<string, number>
	findings?: SecurityFinding[]
	routes?: SecurityRoute[]
}
type Job = {
	job?: string
	title?: string
	source?: string
	mode?: string
	class?: string
	heavy?: boolean
	schedule?: string
	next_due?: number
	last_start?: number | null
	last_status?: string | null
	last_summary?: string
	why?: string
}
type Timer = { unit?: string; title?: string; last?: number; next?: number | null; schedule?: string }
type Note = {
	ts?: number
	kind?: string
	severity?: string
	title?: string
	ok?: boolean
	channels?: string[]
	note?: string
	skipped?: string
}

const tile = (label: string, value: string, sub?: string) => (
	<div className="rounded-lg border border-border bg-card p-3">
		<div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
		<div className="text-xl font-semibold tabular-nums">{value}</div>
		{sub ? <div className="text-xs text-muted-foreground">{sub}</div> : null}
	</div>
)

const H2 = ({ children }: { children: React.ReactNode }) => (
	<h2 className="text-lg font-semibold mt-8 mb-2">{children}</h2>
)

const AUTOFIX_STALE_S = 300
const SECURITY_STALE_S = 12 * 3600
const SEVERITY_ORDER = ["crit", "warn", "info", "ok"]
const SEVERITY_TEXT: Record<string, string> = { crit: "Critical", warn: "Warning", info: "Info", ok: "OK" }
const severityRank = (severity?: string) => {
	const i = SEVERITY_ORDER.indexOf(severity ?? "")
	return i < 0 ? SEVERITY_ORDER.length : i
}
const routeNeedsAttention = (r: SecurityRoute) =>
	!r.expect || r.got === "dead" || r.expect === "retired" || (r.expect === "access" && r.got !== "access")

const autofixDetail = (s: AutofixService) => {
	if (s.hold) return `Held since ${when(s.hold.since)}: ${s.hold.reason ?? "no reason given"}`
	if (s.down_s) return `Down ${dur(s.down_s)}: ${s.detail ?? ""}`
	return s.last_action ? `Last fix: ${s.last_action}` : ""
}

const AutofixSection = ({ data }: { data: Autofix | null }) => {
	if (!data) {
		return (
			<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">
				<Trans>Waiting for the first data</Trans>
			</div>
		)
	}
	const stale = Date.now() / 1000 - (data.generated_at ?? 0) > AUTOFIX_STALE_S
	const events = data.events ?? []
	return (
		<>
			{stale ? (
				<p className="text-sm text-red-500 mb-2">
					<Trans>The healer has not reported recently, so this may be out of date.</Trans>
				</p>
			) : null}
			{data.paused ? (
				<p className="text-sm text-yellow-500 mb-2">
					<Trans>Auto-fix is paused for every service.</Trans>
				</p>
			) : null}
			<Table stack>
				<TableHeader className="bg-table-header">
					<TableRow>
						<TableHead className="w-24">
							<Trans>State</Trans>
						</TableHead>
						<TableHead className="w-48">
							<Trans>Service</Trans>
						</TableHead>
						<TableHead>
							<Trans>Detail</Trans>
						</TableHead>
						<TableHead className="w-28 text-right">
							<Trans>Fixes · 1h</Trans>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{(data.services ?? []).map((s, i) => (
						<TableRow key={s.name ?? i}>
							<TableCell>
								<span className="flex items-center gap-1.5">
									<span className={`block size-2 rounded-full ${dotFor(s.state)}`} />
									{s.state ?? ""}
								</span>
							</TableCell>
							<TableCell className="font-medium">{s.name ?? ""}</TableCell>
							<TableCell className="text-sm text-muted-foreground">{autofixDetail(s)}</TableCell>
							<TableCell className="text-right tabular-nums text-muted-foreground">
								{s.attempts_1h ?? 0} / {data.max_attempts_per_hour ?? 0}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<h3 className="text-sm font-semibold mt-4 mb-2">
				<Trans>Recent auto-fixes</Trans>
			</h3>
			{events.length ? (
				<ul className="rounded-lg border border-border bg-card p-4 text-sm space-y-2">
					{events.map((e, i) => (
						<li key={`${e.t ?? 0}-${i}`} className="flex items-start gap-2">
							<span className={`block size-2 mt-1.5 shrink-0 rounded-full ${dotFor(e.ok ? "ok" : "failed")}`} />
							<span className="min-w-0">
								<span className="font-medium">{e.service ?? ""}</span>{" "}
								<span className="text-muted-foreground">{when(e.t)}</span>
								<span className="block text-muted-foreground break-words">
									{(e.actions ?? []).join("; ")} ({(e.causes ?? []).join("; ")})
								</span>
							</span>
						</li>
					))}
				</ul>
			) : (
				<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">
					<Trans>No auto-fixes recorded.</Trans>
				</div>
			)}
		</>
	)
}

const SecuritySection = ({ data }: { data: Security | null }) => {
	if (!data) {
		return (
			<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">
				<Trans>Waiting for the first data</Trans>
			</div>
		)
	}
	const stale = Date.now() / 1000 - (data.generated_at ?? 0) > SECURITY_STALE_S
	const counts = data.counts ?? {}
	const findings = [...(data.findings ?? [])].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
	const routes = (data.routes ?? []).filter(routeNeedsAttention)
	return (
		<>
			{stale ? (
				<p className="text-sm text-red-500 mb-2">
					<Trans>The security check has not reported in over 12 hours, so this may be out of date.</Trans>
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm mb-2">
				<span className={`block size-2 rounded-full ${dotFor(data.level)}`} />
				<span className="font-medium">{SEVERITY_TEXT[data.level ?? ""] ?? ""}</span>
				<span className="text-muted-foreground">
					{counts.crit ?? 0} critical · {counts.warn ?? 0} warnings · {counts.info ?? 0} notes
					{data.generated_at ? ` · ${when(data.generated_at)}` : ""}
				</span>
			</div>
			{findings.length ? (
				<Table stack>
					<TableHeader className="bg-table-header">
						<TableRow>
							<TableHead className="w-28">
								<Trans>Severity</Trans>
							</TableHead>
							<TableHead className="w-32">
								<Trans>Check</Trans>
							</TableHead>
							<TableHead>
								<Trans>Finding</Trans>
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{findings.map((f, i) => (
							<TableRow key={`${f.check ?? ""}-${i}`}>
								<TableCell>
									<span className="flex items-center gap-1.5">
										<span className={`block size-2 rounded-full ${dotFor(f.severity)}`} />
										{SEVERITY_TEXT[f.severity ?? ""] ?? ""}
									</span>
								</TableCell>
								<TableCell className="text-muted-foreground">{f.check ?? ""}</TableCell>
								<TableCell>
									<span className="block font-medium">{f.title ?? ""}</span>
									{f.detail ? <span className="block text-sm text-muted-foreground">{f.detail}</span> : null}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			) : (
				<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">
					<Trans>No exposure found.</Trans>
				</div>
			)}
			{routes.length ? (
				<>
					<h3 className="text-sm font-semibold mt-4 mb-2">
						<Trans>Routes needing attention</Trans>
					</h3>
					<Table stack>
						<TableHeader className="bg-table-header">
							<TableRow>
								<TableHead>
									<Trans>Host</Trans>
								</TableHead>
								<TableHead className="w-32">
									<Trans>Expected</Trans>
								</TableHead>
								<TableHead className="w-32">
									<Trans>Got</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{routes.map((r, i) => (
								<TableRow key={r.host ?? i}>
									<TableCell className="font-medium break-all">{r.host ?? ""}</TableCell>
									<TableCell className="text-muted-foreground">
										{r.expect ? r.expect : <Trans>not in config</Trans>}
									</TableCell>
									<TableCell className="text-muted-foreground">{r.got ?? ""}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</>
			) : null}
		</>
	)
}

export default memo(() => {
	const autofix = useMaintenanceFile<Autofix>("autofix.json")
	const security = useMaintenanceFile<Security>("security.json")
	const actions = useMaintenanceFile<{ recent?: Action[]; totals?: Record<string, number>; journal?: Journal[] }>(
		"actions.json"
	)
	const routine = useMaintenanceFile<{
		routine?: Cadence[]
		valid?: boolean
		errors?: string[]
		freeze?: { title?: string; from?: number; to?: number; active?: boolean }[]
		windows?: { name?: string; window?: string }[]
		state?: { halted?: string[] }
	}>("routine.json")
	const schedule = useMaintenanceFile<{ timers?: Timer[] }>("schedule.json")
	const jobs = useMaintenanceFile<{
		jobs?: Job[]
		counts?: Record<string, number>
		tick?: { status?: string; summary?: string }
		config_problems?: unknown
	}>("jobs.json")
	const notes = useMaintenanceFile<{
		counts?: { "24h"?: Record<string, number>; "7d"?: Record<string, number> }
		legs?: Record<
			string,
			{ ok?: number; fails?: number; last_ok?: number | null; last_fail?: number | null; broken?: boolean }
		>
		by_kind_24h?: Record<string, number>
		waiting?: number
		recent?: Note[]
	}>("notifications.json")
	const pressure = useMaintenanceFile<{
		level?: number
		level_name?: string
		ladder?: { level?: number; name?: string; what?: string; mode?: string }[]
		classes?: { class?: string; members?: string[] }[]
	}>("pressure.json")

	const t = actions?.totals ?? {}
	const n24 = notes?.counts?.["24h"] ?? {}
	const n7 = notes?.counts?.["7d"] ?? {}

	return (
		<>
			<div className="mb-4">
				<h1 className="text-2xl font-semibold mb-1">
					<Trans>Maintenance</Trans>
				</h1>
				<p className="text-sm text-muted-foreground">
					<Trans>What the engine did, what runs when, and what it told you.</Trans>
				</p>
			</div>

			<div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 mb-2">
				{tile("Actions · 24h", String(t.actions_24h ?? 0), `${t.actions_7d ?? 0} this week`)}
				{tile("Freed · 24h", bytes(t.freed_24h), `${bytes(t.freed_7d)} this week`)}
				{tile("Freed · 30d", bytes(t.freed_30d))}
				{tile("Actions · 30d", String(t.actions_30d ?? 0))}
				{tile("Last change", actions?.journal?.[0]?.ts ? when(actions.journal[0].ts) : "Never")}
			</div>

			{routine &&
			(routine.valid === false || routine.errors?.length || routine.state?.halted?.length || routine.freeze?.length) ? (
				<div className="rounded-lg border border-border bg-card p-4 mt-4 text-sm space-y-1">
					{routine.valid === false ? (
						<p className="text-red-500">
							<Trans>The routine file is not valid — the scheduler is not running it.</Trans>
						</p>
					) : null}
					{(routine.errors ?? []).map((e, i) => (
						<p key={i} className="text-red-500">
							{e}
						</p>
					))}
					{(routine.state?.halted ?? []).map((x, i) => (
						<p key={i} className="text-yellow-500">
							<Trans>Halted:</Trans> {x}
						</p>
					))}
					{(routine.freeze ?? []).map((f, i) => (
						<p key={i} className="text-muted-foreground">
							<Trans>Change freeze</Trans>: {f.title ?? ""}{" "}
							{f.active ? (
								<span className="text-yellow-500">
									(<Trans>active now</Trans>)
								</span>
							) : null}
						</p>
					))}
				</div>
			) : null}

			<H2>
				<Trans>Auto-fix</Trans>
			</H2>
			<AutofixSection data={autofix} />

			<H2>
				<Trans>Security</Trans>
			</H2>
			<SecuritySection data={security} />

			<H2>
				<Trans>Recent actions</Trans>
			</H2>
			{!actions?.recent?.length ? (
				<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-muted-foreground text-sm">
					<Trans>No actions recorded.</Trans>
				</div>
			) : (
				<Table stack>
					<TableHeader className="bg-table-header">
						<TableRow>
							<TableHead className="w-28">
								<Trans>When</Trans>
							</TableHead>
							<TableHead className="w-40">
								<Trans>Task</Trans>
							</TableHead>
							<TableHead>
								<Trans>Action</Trans>
							</TableHead>
							<TableHead className="w-32">
								<Trans>Outcome</Trans>
							</TableHead>
							<TableHead className="w-24 text-right">
								<Trans>Freed</Trans>
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{actions.recent.slice(0, 40).map((a, i) => (
							<TableRow key={i}>
								<TableCell className="text-muted-foreground whitespace-nowrap">{when(a.ts)}</TableCell>
								<TableCell className="font-mono text-xs">{a.task ?? ""}</TableCell>
								<TableCell>
									{a.action ?? ""}
									{a.target ? <span className="block text-xs text-muted-foreground font-mono">{a.target}</span> : null}
								</TableCell>
								<TableCell>
									<span className="flex items-center gap-1.5">
										<span className={`block size-2 rounded-full ${dotFor(a.outcome)}`} />
										{a.outcome ?? ""}
									</span>
								</TableCell>
								<TableCell className="text-right tabular-nums">{bytes(a.bytes)}</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}

			{(actions?.journal?.length ?? 0) > 0 ? (
				<>
					<H2>
						<Trans>Change log</Trans>
					</H2>
					<ul className="space-y-2">
						{(actions?.journal ?? []).slice(0, 12).map((j, i) => (
							<li key={i} className="rounded-lg border border-border bg-card p-3">
								<div className="flex items-baseline justify-between gap-3">
									<span className="text-sm font-medium">{j.title}</span>
									<span className="text-xs text-muted-foreground whitespace-nowrap">{when(j.ts)}</span>
								</div>
								{j.detail ? <p className="text-sm text-muted-foreground mt-1">{j.detail}</p> : null}
							</li>
						))}
					</ul>
				</>
			) : null}

			<H2>
				<Trans>Routine</Trans>
			</H2>
			<div className="grid gap-3 md:grid-cols-2">
				{(routine?.routine ?? []).map((c) => (
					<div key={c.name} className="rounded-lg border border-border bg-card p-4">
						<div className="flex items-baseline justify-between mb-2">
							<h3 className="text-sm font-semibold capitalize">{c.cadence || c.name || ""}</h3>
							<span className="text-xs text-muted-foreground">
								{c.window ?? ""}
								{c.counts
									? ` · ${Object.entries(c.counts)
											.map(([k, v]) => `${v} ${k}`)
											.join(", ")}`
									: ""}
							</span>
						</div>
						<ul className="text-sm">
							{(c.steps ?? []).map((s, i) => (
								<li key={i} className="flex items-center gap-2 py-0.5 border-t border-border/40">
									<span className={`block size-2 rounded-full ${dotFor(s.state || s.mode)}`} />
									<span>{s.title || s.task || ""}</span>
									<span className="ms-auto text-xs text-muted-foreground">{s.class ?? ""}</span>
								</li>
							))}
						</ul>
					</div>
				))}
			</div>

			{(schedule?.timers?.length ?? 0) > 0 ? (
				<>
					<H2>
						<Trans>Timers</Trans>
					</H2>
					<Table stack>
						<TableHeader>
							<TableRow>
								<TableHead>
									<Trans>Timer</Trans>
								</TableHead>
								<TableHead className="w-44">
									<Trans>Schedule</Trans>
								</TableHead>
								<TableHead className="w-28">
									<Trans>Last run</Trans>
								</TableHead>
								<TableHead className="w-28">
									<Trans>Next run</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{(schedule?.timers ?? []).map((x) => (
								<TableRow key={x.unit}>
									<TableCell>
										<span className="font-medium">{x.title || x.unit}</span>
										<span className="block text-xs text-muted-foreground font-mono">{x.unit}</span>
									</TableCell>
									<TableCell className="text-muted-foreground font-mono text-xs">{x.schedule ?? ""}</TableCell>
									<TableCell className="text-muted-foreground">{when(x.last)}</TableCell>
									<TableCell className="text-muted-foreground">{x.next ? when(x.next) : "—"}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</>
			) : null}

			{(jobs?.jobs?.length ?? 0) > 0 ? (
				<>
					<H2>
						<Trans>Everything that runs</Trans>
					</H2>
					{jobs?.tick?.summary ? (
						<p className="text-xs text-muted-foreground mb-2">
							<span className={`inline-block size-2 rounded-full me-1.5 ${dotFor(jobs.tick.status)}`} />
							<Trans>Scheduler:</Trans> {jobs.tick.summary}
						</p>
					) : null}
					<Table stack>
						<TableHeader>
							<TableRow>
								<TableHead>
									<Trans>What</Trans>
								</TableHead>
								<TableHead className="w-40">
									<Trans>Cadence</Trans>
								</TableHead>
								<TableHead className="w-32">
									<Trans>Last run</Trans>
								</TableHead>
								<TableHead className="w-28">
									<Trans>Next run</Trans>
								</TableHead>
								<TableHead className="w-16">
									<Trans>Class</Trans>
								</TableHead>
								<TableHead className="w-28">
									<Trans>Run by</Trans>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{(jobs?.jobs ?? []).slice(0, 60).map((j) => (
								<TableRow key={j.job}>
									<TableCell>
										<span className="font-medium">{j.title || j.job}</span>
										{j.why ? <span className="block text-xs text-muted-foreground">{j.why}</span> : null}
									</TableCell>
									<TableCell className="font-mono text-xs text-muted-foreground">{j.schedule ?? ""}</TableCell>
									<TableCell>
										<span className="flex items-center gap-1.5">
											{typeof j.last_start === "number" ? (
												<span className={`block size-2 rounded-full ${dotFor(j.last_status ?? "")}`} />
											) : null}
											<span className="text-muted-foreground">{j.last_start ? when(j.last_start) : "never"}</span>
										</span>
									</TableCell>
									<TableCell className="text-muted-foreground">{j.next_due ? when(j.next_due) : "—"}</TableCell>
									<TableCell className="text-muted-foreground">{j.class ?? ""}</TableCell>
									<TableCell className="text-muted-foreground">{j.source ?? ""}</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</>
			) : null}

			{notes ? (
				<>
					<H2>
						<Trans>Notifications</Trans>
					</H2>
					<div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
						{tile("Sent · 24h", String(n24.sent ?? 0), `${n24.sms ?? 0} SMS · ${n24.email ?? 0} email`)}
						{tile("Failed · 24h", String(n24.failed ?? 0), `${n24.skipped ?? 0} skipped`)}
						{tile("Sent · 7 days", String(n7.sent ?? 0))}
						{tile("Waiting to retry", String(notes.waiting ?? 0))}
					</div>
					<div className="space-y-1">
						{Object.entries(notes.legs ?? {}).map(([k, v]) => (
							<div key={k} className="flex items-center gap-2 text-sm">
								<span className={`block size-2 rounded-full ${dotFor(v.broken ? "crit" : "ok")}`} />
								<span className="capitalize">{k}</span>
								<span className="text-muted-foreground">
									{v.ok ?? 0} sent · {v.fails ?? 0} failed
									{v.last_ok ? ` · last ${when(v.last_ok)}` : ""}
								</span>
							</div>
						))}
					</div>
					{notes.recent?.length ? (
						<ul className="mt-3 space-y-1">
							{notes.recent.slice(0, 10).map((r, i) => (
								<li key={i} className="flex items-center gap-2 py-1 border-t border-border/40 text-sm">
									<span
										className={`block size-2 rounded-full ${dotFor(r.ok === false ? "failed" : r.skipped ? "skipped" : "done")}`}
									/>
									<span className="text-muted-foreground whitespace-nowrap">{when(r.ts)}</span>
									<span className="truncate">{r.title}</span>
									<span className="ms-auto text-xs text-muted-foreground whitespace-nowrap">
										{r.skipped || r.channels?.join(", ") || ""}
									</span>
								</li>
							))}
						</ul>
					) : null}
				</>
			) : null}

			{(pressure?.ladder?.length ?? 0) > 0 || (pressure?.classes?.length ?? 0) > 0 ? (
				<>
					<H2>
						<Trans>Service classes & the response ladder</Trans>
					</H2>
					{(pressure?.ladder?.length ?? 0) > 0 ? (
						<div className="rounded-lg border border-border bg-card p-4 mb-3">
							<div className="flex items-baseline justify-between mb-2">
								<h3 className="text-sm font-semibold">
									<Trans>Response ladder</Trans>
								</h3>
								<span className="text-xs text-muted-foreground">
									<Trans>right now: level</Trans> {pressure?.level ?? 0}{" "}
									{pressure?.level_name ? `(${pressure.level_name})` : ""}
								</span>
							</div>
							<ol className="text-sm">
								{(pressure?.ladder ?? []).map((s) => (
									<li
										key={s.level}
										className={`flex items-start gap-2 py-1 border-t border-border/40 ${s.level === pressure?.level ? "font-medium" : ""}`}
									>
										<span className="w-6 text-muted-foreground tabular-nums">{s.level}</span>
										<span className="w-24 capitalize">{s.name}</span>
										<span className="flex-1 text-muted-foreground">{s.what}</span>
										{s.mode === "apply" ? (
											<span className="text-xs text-green-500 shrink-0">
												<Trans>acts</Trans>
											</span>
										) : s.mode === "report" ? (
											<span className="text-xs text-muted-foreground shrink-0">
												<Trans>report only</Trans>
											</span>
										) : null}
									</li>
								))}
							</ol>
						</div>
					) : null}
					{(pressure?.classes?.length ?? 0) > 0 ? (
						<Table stack>
							<TableHeader>
								<TableRow>
									<TableHead className="w-20">
										<Trans>Class</Trans>
									</TableHead>
									<TableHead className="w-20 text-right">
										<Trans>Members</Trans>
									</TableHead>
									<TableHead>
										<Trans>What happens to it</Trans>
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{(pressure?.classes ?? []).map((c) => (
									<TableRow key={c.class}>
										<TableCell className="font-medium">{c.class}</TableCell>
										<TableCell className="text-right tabular-nums">{c.members?.length ?? 0}</TableCell>
										<TableCell className="text-muted-foreground text-xs truncate max-w-xl">
											{(c.members ?? []).slice(0, 8).join(", ")}
											{(c.members?.length ?? 0) > 8 ? ` +${(c.members?.length ?? 0) - 8} more` : ""}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					) : null}
				</>
			) : null}

			<FooterRepoLink />
		</>
	)
})
