// A domain's access log (Ohmz fork), one page per domain: ohmz.cloud reads web.json, ohmzhomelab.ca reads web-homelab.json.
// The engine builds each from two sources: the access logs of the apps that keep one (one row per request, with the
// User-Agent) and net-watch's Cloudflare edge rows for every other host on the domain (one row per hour, host and address,
// with a count and the kind of path). Every host also carries the local port the tunnel sends it to and the container there,
// shown in the "Sites and ports" table and on each row. Every row is enriched with DB-IP Lite city/ASN and tagged:
// "you" (the address or its IPv6 /64 signed in to one of your apps), "stranger" (anyone else on a sign-in app) and "blocked"
// (Cloudflare blocked or challenged it). Server-side only: no client tracker, no cookie, no fingerprint. A network organization
// is the IP owner, not a person; e-mail scanners can appear here too.
//
// Phones get a compact card per row instead of the generic stacked table (which gives every field its own labelled line), and
// both layouts render PAGE rows at a time: the file can hold 2,000.
import { Plural, Trans, useLingui } from "@lingui/react/macro"
import { type ReactNode, memo, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useMaintenanceFile, when } from "@/lib/maintenance"

type Row = {
	ts: number
	host?: string
	port?: number | null
	source?: "log" | "cf"
	count?: number
	ip: string
	country?: string
	region?: string
	city?: string
	asn?: number
	org?: string
	device?: string
	browser?: string
	os?: string
	path?: string
	referer?: string
	status?: number
	bytes?: number
	you?: boolean
	stranger?: boolean
	blocked?: number
}

type Site = {
	host: string
	private?: boolean
	source?: "log" | "cf"
	requests: number
	you: number
	visitors: number
	strangers: number
	blocked: number
	last?: number | null
	tunnel?: boolean
	port?: number | null
	app?: string
	service?: string
}

type Source = { status?: string; error?: string | null; container?: string }

type Geofence = {
	status?: "ok" | "problem" | "off"
	rule?: string
	countries?: string[]
	wide?: { hosts?: string[]; countries?: string[] } | null
	trusted?: { allow?: number; signin?: number; second?: number }
	host?: { status?: string; ports?: number[]; countries?: string[]; drops?: number | null } | null
	problems?: string[]
	checked?: number | null
	blocked_24h?: { requests?: number; countries?: [string, number, number][] }
}

type WebFile = {
	geofence?: Geofence
	available?: boolean
	generated?: number
	domain?: string
	rows?: Row[]
	total?: number
	sites?: Site[]
	window?: { from?: number | null; to?: number | null; days?: number }
	sources?: { logs?: Record<string, Source>; cloudflare?: Source; geo?: Source; tunnel?: Source }
	note?: string
	attribution?: string
}

const ALL = "__all__"
const HIDE_ME_KEY = "web.hideMe"
const PAGE = 100
const SITES_SHOWN = 10

function time(ts?: number): string {
	if (!ts) return "-"
	return new Date(ts * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

function readHideMe(): boolean {
	try {
		return localStorage.getItem(HIDE_ME_KEY) !== "0"
	} catch {
		return true
	}
}

const num = (n: number) => n.toLocaleString()

function Stat({ label, value }: { label: ReactNode; value: string | number }) {
	return (
		<div className="rounded-lg border border-border bg-card px-3 py-2 sm:px-4 sm:py-3">
			<div className="text-xs leading-tight text-muted-foreground">{label}</div>
			<div className="mt-1 text-2xl numeral sm:text-3xl">{value}</div>
		</div>
	)
}

function StatusBadge({ status }: { status?: number }) {
	return <Badge variant={status && status >= 400 ? "danger" : "secondary"}>{status ?? "-"}</Badge>
}

function Tags({ r }: { r: Row }) {
	if (!r.you && !r.stranger && !r.blocked) return null
	return (
		<span className="inline-flex flex-wrap gap-1">
			{r.you && (
				<Badge variant="secondary">
					<Trans>You</Trans>
				</Badge>
			)}
			{r.stranger && (
				<Badge variant="warning">
					<Trans>Stranger</Trans>
				</Badge>
			)}
			{!!r.blocked && (
				<Badge variant="danger">
					<Trans>Blocked ×{r.blocked}</Trans>
				</Badge>
			)}
		</span>
	)
}

function Requests({ count }: { count?: number }) {
	return (
		<span className="text-muted-foreground">
			<Plural value={count ?? 0} one="×# request" other="×# requests" />
		</span>
	)
}

/** Where the tunnel sends a host on this server: the local port and the container (or process) listening there. */
function Port({ s }: { s: Pick<Site, "tunnel" | "port" | "app" | "service"> }) {
	if (s.port)
		return (
			<span>
				<span className="font-mono">:{s.port}</span>
				{s.app && <span className="text-muted-foreground"> {s.app}</span>}
			</span>
		)
	if (s.tunnel) return <span className="font-mono text-muted-foreground">{s.service || "-"}</span>
	return (
		<span className="text-muted-foreground">
			<Trans>not on this tunnel</Trans>
		</span>
	)
}

/** Every host on the domain with its port and its week's totals; picking one filters the request log below. */
function SitesTable({
	sites,
	hideMe,
	site,
	onPick,
}: {
	sites: Site[]
	hideMe: boolean
	site: string
	onPick: (host: string) => void
}) {
	const [all, setAll] = useState(false)
	const count = (s: Site) => s.requests - (hideMe ? s.you : 0)
	// busiest first by the number shown, so hiding your own visits reorders the list
	const sorted = useMemo(
		() => [...sites].sort((x, y) => count(y) - count(x) || x.host.localeCompare(y.host)),
		[sites, hideMe]
	)
	const list = all ? sorted : sorted.slice(0, SITES_SHOWN)
	const reqs = (s: Site) => num(count(s))
	const last = (s: Site) => (s.last ? time(s.last) : <Trans>not this week</Trans>)
	const pick = (host: string) => onPick(site === host ? ALL : host)
	return (
		<section className="mb-6">
			<h2 className="mb-2 text-sm font-medium">
				<Trans>Sites and ports</Trans>
			</h2>
			<ul className="surface divide-y divide-border/60 border border-border/60 bg-card sm:hidden">
				{list.map((s) => (
					<li key={s.host}>
						<button
							type="button"
							onClick={() => pick(s.host)}
							aria-pressed={site === s.host}
							className={`w-full space-y-1 px-3 py-2.5 text-start text-xs ${site === s.host ? "bg-muted" : ""}`}
						>
							<div className="flex items-center justify-between gap-2">
								<span className="truncate text-sm font-medium">{s.host}</span>
								<span className="shrink-0 numeral">{reqs(s)}</span>
							</div>
							<div className="flex items-center justify-between gap-2">
								<span className="truncate">
									<Port s={s} />
								</span>
								<span className="shrink-0 text-muted-foreground">{last(s)}</span>
							</div>
							{(s.private || s.strangers > 0 || s.blocked > 0) && (
								<div className="flex flex-wrap gap-1">
									{s.private && (
										<Badge variant="outline">
											<Trans>sign-in</Trans>
										</Badge>
									)}
									{s.strangers > 0 && (
										<Badge variant="warning">
											<Plural value={s.strangers} one="# stranger" other="# strangers" />
										</Badge>
									)}
									{s.blocked > 0 && (
										<Badge variant="danger">
											<Trans>{s.blocked} blocked</Trans>
										</Badge>
									)}
								</div>
							)}
						</button>
					</li>
				))}
			</ul>
			<div className="hidden overflow-x-auto sm:block">
				<Table>
					<TableHeader className="bg-table-header">
						<TableRow>
							<TableHead>
								<Trans>Site</Trans>
							</TableHead>
							<TableHead>
								<Trans>Port on this server</Trans>
							</TableHead>
							<TableHead className="text-right">
								<Trans>Requests</Trans>
							</TableHead>
							<TableHead className="text-right">
								<Trans>Visitors</Trans>
							</TableHead>
							<TableHead className="text-right">
								<Trans>Strangers</Trans>
							</TableHead>
							<TableHead className="text-right">
								<Trans>Blocked</Trans>
							</TableHead>
							<TableHead>
								<Trans>Last seen</Trans>
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{list.map((s) => (
							<TableRow key={s.host} data-state={site === s.host ? "selected" : undefined}>
								<TableCell className="text-xs">
									<button type="button" className="font-medium hover:underline" onClick={() => pick(s.host)}>
										{s.host}
									</button>
									{s.private && (
										<Badge variant="outline" className="ms-2">
											<Trans>sign-in</Trans>
										</Badge>
									)}
								</TableCell>
								<TableCell className="text-xs">
									<Port s={s} />
								</TableCell>
								<TableCell className="text-right text-xs numeral">{reqs(s)}</TableCell>
								<TableCell className="text-right text-xs numeral">{num(s.visitors)}</TableCell>
								<TableCell className="text-right text-xs numeral">
									{s.strangers ? <span className="text-amber-600 dark:text-amber-400">{num(s.strangers)}</span> : "-"}
								</TableCell>
								<TableCell className="text-right text-xs numeral">
									{s.blocked ? <span className="text-red-600 dark:text-red-400">{num(s.blocked)}</span> : "-"}
								</TableCell>
								<TableCell className="whitespace-nowrap text-xs text-muted-foreground">{last(s)}</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</div>
			{sites.length > SITES_SHOWN && (
				<div className="mt-2 text-center">
					<Button variant="ghost" size="sm" onClick={() => setAll((v) => !v)}>
						{all ? <Trans>Show fewer sites</Trans> : <Trans>Show all {sites.length} sites</Trans>}
					</Button>
				</div>
			)}
		</section>
	)
}

/** One row as a compact phone card: site and status, time, address and tags, network and place, then device or path. */
function PhoneRow({ r, pathLabel }: { r: Row; pathLabel: (p?: string) => string }) {
	const cf = r.source === "cf"
	const place = [r.city || r.region, r.country].filter(Boolean).join(", ")
	return (
		<li className="space-y-1 px-3 py-3 text-xs">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<div className="truncate text-sm font-medium">
						{r.host || "-"}
						{r.port ? <span className="font-mono font-normal text-muted-foreground"> :{r.port}</span> : null}
					</div>
					<div className="text-muted-foreground">
						{time(r.ts)}
						{cf && (
							<>
								{" · "}
								<Trans>Cloudflare, that hour</Trans>
							</>
						)}
					</div>
				</div>
				<StatusBadge status={r.status} />
			</div>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<span className="font-mono">{r.ip}</span>
				<Tags r={r} />
			</div>
			<div className="truncate">
				<span className="font-medium">{r.org || "-"}</span>
				{r.asn ? <span className="text-muted-foreground"> AS{r.asn}</span> : null}
				{place && <span className="text-muted-foreground"> · {place}</span>}
			</div>
			<div className="truncate text-muted-foreground">
				{cf ? (
					<>
						<span className="text-foreground">{pathLabel(r.path) || "-"}</span> <Requests count={r.count} />
					</>
				) : (
					<>
						{r.browser || "-"} / {r.os || "-"} · <span className="font-mono text-foreground">{r.path || "-"}</span>
					</>
				)}
			</div>
		</li>
	)
}

export default memo(({ domain = "ohmz.cloud", file = "web.json" }: { domain?: string; file?: string }) => {
	const { t } = useLingui()
	const web = useMaintenanceFile<WebFile>(file)
	const [site, setSite] = useState(ALL)
	const [hideMe, setHideMe] = useState(readHideMe)
	const [shown, setShown] = useState(PAGE)

	useEffect(() => {
		document.title = "OhmzMaintainer"
	}, [])

	const toggleHideMe = (on: boolean) => {
		setHideMe(on)
		try {
			localStorage.setItem(HIDE_ME_KEY, on ? "1" : "0")
		} catch {
			// a blocked storage only loses the remembered choice
		}
	}

	const pathLabel = (path?: string) => {
		const names: Record<string, string> = { auth_login: t`Sign-in`, auth_api: t`API`, other: t`Other` }
		return (path || "")
			.split(",")
			.filter(Boolean)
			.map((p) => names[p] ?? p)
			.join(", ")
	}

	const sites = web?.sites ?? []
	const rows = useMemo(
		() => (web?.rows ?? []).filter((r) => (site === ALL || r.host === site) && !(hideMe && r.you)),
		[web, site, hideMe]
	)
	// a new filter starts again from the first page
	useEffect(() => setShown(PAGE), [site, hideMe])
	const visible = rows.slice(0, shown)
	const picked = site === ALL ? sites : sites.filter((s) => s.host === site)
	const requests = picked.reduce((n, s) => n + s.requests - (hideMe ? s.you : 0), 0)
	const visitors = picked.reduce((n, s) => n + s.visitors, 0)
	const strangers = picked.reduce((n, s) => n + s.strangers, 0)
	const networks = new Set(rows.map((r) => r.org).filter(Boolean)).size
	const truncated = (web?.total ?? 0) > (web?.rows?.length ?? 0)
	const days = web?.window?.days ?? 7
	const hasLogs = Object.keys(web?.sources?.logs ?? {}).length > 0
	const errors = [
		...Object.entries(web?.sources?.logs ?? {})
			.filter(([, s]) => s.error)
			.map(([host, s]) => `${host}: ${s.error}`),
		...(web?.sources?.cloudflare?.error ? [`Cloudflare: ${web.sources.cloudflare.error}`] : []),
		...(web?.sources?.tunnel?.error ? [`Tunnel: ${web.sources.tunnel.error}`] : []),
	]

	return (
		<>
			<div className="mb-4">
				<h1 className="page-title mb-1.5">{domain}</h1>
				<p className="text-sm text-muted-foreground">
					<Trans>
						Every {domain} site over the last {days} days, and the port on this server each one reaches.
					</Trans>{" "}
					<span className="hidden sm:inline">
						{hasLogs ? (
							<Trans>
								Apps that keep an access log show each request; the rest show Cloudflare's hourly totals. Server-side
								only; no client-side tracker or cookie.
							</Trans>
						) : (
							<Trans>
								Each row is Cloudflare's hourly total for one visitor on one site. Server-side only; no client-side
								tracker or cookie.
							</Trans>
						)}
					</span>
				</p>
			</div>

			{web === null ? (
				<div className="rounded-lg border border-border bg-card px-4 py-10 text-center text-muted-foreground text-sm">
					<Trans>Loading the website log…</Trans>
				</div>
			) : web.available === false ? (
				<div className="rounded-lg border border-border bg-card px-4 py-10 text-center text-muted-foreground text-sm">
					{errors.length ? (
						<Trans>No website log yet. {errors.join("; ")}</Trans>
					) : (
						<Trans>No public requests have reached {domain} yet.</Trans>
					)}
				</div>
			) : (
				<>
					<div className="mb-3 flex flex-wrap items-center gap-x-6 gap-y-2 sm:mb-4">
						<Select value={site} onValueChange={setSite}>
							<SelectTrigger className="w-full sm:w-80" aria-label={t`Site`}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={ALL}>
									<Trans>All sites</Trans> ({sites.length})
								</SelectItem>
								{sites.map((s) => (
									<SelectItem key={s.host} value={s.host}>
										{s.host}
										{s.port ? ` :${s.port}` : ""}
										{s.private ? ` · ${t`sign-in`}` : ""} ({num(s.requests - (hideMe ? s.you : 0))})
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<div className="flex items-center gap-2">
							<Switch id="web-hide-me" checked={hideMe} onCheckedChange={toggleHideMe} />
							<Label htmlFor="web-hide-me" className="text-sm">
								<Trans>Hide my own visits</Trans>
							</Label>
						</div>
						<span className="ms-auto text-xs text-muted-foreground">
							<Trans>Updated {when(web.generated)}</Trans>
						</span>
					</div>

					<div className="mb-4 grid grid-cols-2 gap-2 sm:mb-6 sm:gap-3 lg:grid-cols-4">
						<Stat label={<Trans>Requests</Trans>} value={num(requests)} />
						<Stat label={<Trans>Visitors (not you)</Trans>} value={num(visitors)} />
						<Stat label={<Trans>Strangers on sign-in apps</Trans>} value={num(strangers)} />
						<Stat label={<Trans>Networks shown</Trans>} value={num(networks)} />
					</div>

					<CountryBlock fence={web.geofence} />

					<SitesTable sites={sites} hideMe={hideMe} site={site} onPick={setSite} />

					<h2 className="mb-2 text-sm font-medium">
						{site === ALL ? <Trans>Requests, newest first</Trans> : <Trans>Requests to {site}, newest first</Trans>}
					</h2>

					{(truncated || errors.length > 0) && (
						<div className="mb-3 space-y-1 text-xs text-muted-foreground">
							{truncated && (
								<p>
									<Trans>
										The table holds the newest {web.rows?.length} of {web.total} rows; the counts above cover all of
										them.
									</Trans>
								</p>
							)}
							{errors.map((e) => (
								<p key={e} className="text-red-600 dark:text-red-400">
									{e}
								</p>
							))}
						</div>
					)}

					{rows.length === 0 ? (
						<div className="rounded-lg border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
							<Trans>Nothing to show for this site with the current filter.</Trans>
						</div>
					) : (
						<>
							<ul className="surface divide-y divide-border/60 border border-border/60 bg-card sm:hidden">
								{visible.map((r, i) => (
									<PhoneRow key={`${r.ts}-${r.host}-${r.ip}-${i}`} r={r} pathLabel={pathLabel} />
								))}
							</ul>

							<div className="hidden overflow-x-auto sm:block">
								<Table stack>
									<TableHeader className="sticky top-0 z-10 bg-table-header">
										<TableRow>
											<TableHead className="w-40">
												<Trans>Time</Trans>
											</TableHead>
											<TableHead>
												<Trans>Site</Trans>
											</TableHead>
											<TableHead>
												<Trans>Address</Trans>
											</TableHead>
											<TableHead>
												<Trans>Location</Trans>
											</TableHead>
											<TableHead>
												<Trans>Network</Trans>
											</TableHead>
											<TableHead>
												<Trans>Device</Trans>
											</TableHead>
											<TableHead>
												<Trans>Path</Trans>
											</TableHead>
											<TableHead className="w-20 text-right">
												<Trans>Status</Trans>
											</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{visible.map((r, i) => {
											const cf = r.source === "cf"
											return (
												<TableRow key={`${r.ts}-${r.host}-${r.ip}-${i}`}>
													<TableCell className="whitespace-nowrap text-xs text-muted-foreground">
														<div>{time(r.ts)}</div>
														{cf && (
															<div className="text-[10px]">
																<Trans>that hour</Trans>
															</div>
														)}
													</TableCell>
													<TableCell className="text-xs">
														<div className="font-medium">{r.host || "-"}</div>
														<div className="text-[10px] text-muted-foreground">
															{cf ? <Trans>Cloudflare</Trans> : <Trans>origin log</Trans>}
															{r.port ? <span className="font-mono"> · :{r.port}</span> : null}
														</div>
													</TableCell>
													<TableCell className="text-xs">
														<div className="font-mono">{r.ip}</div>
														<div className="mt-1">
															<Tags r={r} />
														</div>
													</TableCell>
													<TableCell className="text-xs">
														<div>{r.country || "-"}</div>
														<div className="text-muted-foreground">{r.city || r.region || ""}</div>
													</TableCell>
													<TableCell className="text-xs">
														<div className="font-medium">{r.org || "-"}</div>
														<div className="text-muted-foreground">{r.asn ? `AS${r.asn}` : ""}</div>
													</TableCell>
													<TableCell className="text-xs">
														{cf ? (
															<span className="text-muted-foreground">-</span>
														) : (
															<>
																<div>
																	{r.browser || "-"} / {r.os || "-"}
																</div>
																<div className="text-muted-foreground">{r.device || ""}</div>
															</>
														)}
													</TableCell>
													<TableCell className="text-xs">
														{cf ? (
															<div>
																{pathLabel(r.path) || "-"} <Requests count={r.count} />
															</div>
														) : (
															<>
																<div className="max-w-[340px] truncate font-mono" title={r.path}>
																	{r.path || "-"}
																</div>
																{r.referer && (
																	<div
																		className="max-w-[340px] truncate text-[10px] text-muted-foreground"
																		title={r.referer}
																	>
																		{r.referer}
																	</div>
																)}
															</>
														)}
													</TableCell>
													<TableCell className="text-right">
														<StatusBadge status={r.status} />
													</TableCell>
												</TableRow>
											)
										})}
									</TableBody>
								</Table>
							</div>

							{rows.length > shown && (
								<div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
									<span>
										<Trans>
											Showing {visible.length} of {rows.length}
										</Trans>
									</span>
									<Button variant="outline" size="sm" onClick={() => setShown((n) => n + PAGE)}>
										<Trans>Show {Math.min(PAGE, rows.length - shown)} more</Trans>
									</Button>
								</div>
							)}
						</>
					)}

					<p className="mt-4 max-w-4xl text-xs text-muted-foreground">
						{web.note} {web.attribution && <span>{web.attribution}</span>}
					</p>
				</>
			)}
		</>
	)
})

// The Cloudflare country block (net-watch's geofence source): which countries pass, who is let through from elsewhere so
// family is never locked out, and what it stopped in the last day.
function CountryBlock({ fence }: { fence?: Geofence }) {
	if (!fence || fence.status === "off" || !fence.status) return null
	const trusted = fence.trusted ?? {}
	const blocked = fence.blocked_24h ?? {}
	const ok = fence.status === "ok"
	return (
		<div className="mb-4 space-y-1 rounded-lg border border-border bg-card px-3 py-2.5 text-sm sm:mb-6">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant={ok ? "outline" : "destructive"}>
					{ok ? <Trans>Country block on</Trans> : <Trans>Country block needs a look</Trans>}
				</Badge>
				<span>
					<Trans>Allowed:</Trans> {(fence.countries ?? []).join(" · ")}
				</span>
				{fence.wide?.hosts?.length ? (
					<span className="text-muted-foreground">
						<Trans>
							{fence.wide.hosts.join(", ")} also: {(fence.wide.countries ?? []).join(" · ")}
						</Trans>
					</span>
				) : null}
			</div>
			<p className="text-xs text-muted-foreground">
				<Trans>
					Let in from anywhere: {num(trusted.signin ?? 0)} signed-in addresses, {num(trusted.second ?? 0)} that DB-IP places
					in an allowed country, {num(trusted.allow ?? 0)} from your config.
				</Trans>
			</p>
			<p className="text-xs text-muted-foreground">
				{(blocked.requests ?? 0) > 0 ? (
					<>
						<Trans>Blocked from elsewhere in the last day: {num(blocked.requests ?? 0)} requests</Trans>
						{" ("}
						{(blocked.countries ?? []).map(([cc, n]) => `${cc} ${num(n)}`).join(", ")}
						{")"}
					</>
				) : (
					<Trans>Nothing blocked from elsewhere in the last day.</Trans>
				)}
			</p>
			{fence.host?.status === "ok" && (
				<p className="text-xs text-muted-foreground">
					<Trans>
						Direct ports on this server (not through Cloudflare): {(fence.host.ports ?? []).map((p) => `:${p}`).join(", ")}{" "}
						allowed from {(fence.host.countries ?? []).join(" · ")}; {num(fence.host.drops ?? 0)} connections dropped since
						the last reload.
					</Trans>
				</p>
			)}
			{!ok && (fence.problems?.length ?? 0) > 0 && (
				<p className="text-xs text-destructive">
					<Trans>Problems:</Trans> {fence.problems?.join(", ")}
				</p>
			)}
		</div>
	)
}
