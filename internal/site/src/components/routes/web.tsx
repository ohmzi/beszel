// ohmz.cloud access log (Ohmz fork). The engine publishes web.json from two sources: the access logs of the apps that keep one
// (one row per request, with the User-Agent) and net-watch's Cloudflare edge rows for every other ohmz.cloud host (one row per
// hour, host and address, with a count and the kind of path). Every row is enriched with DB-IP Lite city/ASN and tagged:
// "you" (the address or its IPv6 /64 signed in to one of your apps), "stranger" (anyone else on a sign-in app) and "blocked"
// (Cloudflare blocked or challenged it). Server-side only: no client tracker, no cookie, no fingerprint. A network organization
// is the IP owner, not a person; e-mail scanners can appear here too.
import { Plural, Trans, useLingui } from "@lingui/react/macro"
import { type ReactNode, memo, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useMaintenanceFile, when } from "@/lib/maintenance"

type Row = {
	ts: number
	host?: string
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
	last?: number
}

type Source = { status?: string; error?: string | null; container?: string }

type WebFile = {
	available?: boolean
	generated?: number
	domain?: string
	rows?: Row[]
	total?: number
	sites?: Site[]
	window?: { from?: number | null; to?: number | null; days?: number }
	sources?: { logs?: Record<string, Source>; cloudflare?: Source; geo?: Source }
	note?: string
	attribution?: string
}

const ALL = "__all__"
const HIDE_ME_KEY = "web.hideMe"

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

function Stat({ label, value }: { label: ReactNode; value: string | number }) {
	return (
		<div className="rounded-lg border border-border bg-card px-4 py-3">
			<div className="text-xs text-muted-foreground">{label}</div>
			<div className="mt-1 text-3xl numeral">{value}</div>
		</div>
	)
}

export default memo(() => {
	const { t } = useLingui()
	const web = useMaintenanceFile<WebFile>("web.json")
	const [site, setSite] = useState(ALL)
	const [hideMe, setHideMe] = useState(readHideMe)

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
	const picked = site === ALL ? sites : sites.filter((s) => s.host === site)
	const requests = picked.reduce((n, s) => n + s.requests - (hideMe ? s.you : 0), 0)
	const visitors = picked.reduce((n, s) => n + s.visitors, 0)
	const strangers = picked.reduce((n, s) => n + s.strangers, 0)
	const networks = new Set(rows.map((r) => r.org).filter(Boolean)).size
	const truncated = (web?.total ?? 0) > (web?.rows?.length ?? 0)
	const days = web?.window?.days ?? 7
	const errors = [
		...Object.entries(web?.sources?.logs ?? {})
			.filter(([, s]) => s.error)
			.map(([host, s]) => `${host}: ${s.error}`),
		...(web?.sources?.cloudflare?.error ? [`Cloudflare: ${web.sources.cloudflare.error}`] : []),
	]

	return (
		<>
			<div className="mb-4">
				<h1 className="page-title mb-1.5">
					<Trans>Website</Trans>
				</h1>
				<p className="text-sm text-muted-foreground">
					<Trans>
						Every ohmz.cloud site over the last {days} days, newest first. Apps that keep an access log show each
						request; the rest show Cloudflare's hourly totals. Server-side only; no client-side tracker or cookie.
					</Trans>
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
						<Trans>No public requests have reached ohmz.cloud yet.</Trans>
					)}
				</div>
			) : (
				<>
					<div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-3">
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
										{s.private ? ` · ${t`sign-in`}` : ""} ({s.requests - (hideMe ? s.you : 0)})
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
					</div>

					<div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
						<Stat label={<Trans>Requests</Trans>} value={requests} />
						<Stat label={<Trans>Visitors (not you)</Trans>} value={visitors} />
						<Stat label={<Trans>Strangers on sign-in apps</Trans>} value={strangers} />
						<Stat label={<Trans>Networks shown</Trans>} value={networks} />
						<Stat label={<Trans>Last published</Trans>} value={when(web.generated)} />
					</div>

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

					<div className="overflow-x-auto">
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
								{rows.length === 0 && (
									<TableRow>
										<TableCell colSpan={8} className="py-8 text-center text-sm text-muted-foreground">
											<Trans>Nothing to show for this site with the current filter.</Trans>
										</TableCell>
									</TableRow>
								)}
								{rows.map((r, i) => {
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
												</div>
											</TableCell>
											<TableCell className="text-xs">
												<div className="font-mono">{r.ip}</div>
												<div className="mt-1 flex flex-wrap gap-1">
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
														{pathLabel(r.path) || "-"}{" "}
														<span className="text-muted-foreground">
															<Plural value={r.count ?? 0} one="×# request" other="×# requests" />
														</span>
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
												<Badge variant={r.status && r.status >= 400 ? "danger" : "secondary"}>{r.status ?? "-"}</Badge>
											</TableCell>
										</TableRow>
									)
								})}
							</TableBody>
						</Table>
					</div>

					<p className="mt-4 max-w-4xl text-xs text-muted-foreground">
						{web.note} {web.attribution && <span>{web.attribution}</span>}
					</p>
				</>
			)}
		</>
	)
})
