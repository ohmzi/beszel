// Ohmz fork: the home screen's to-do list. It turns the engine's published state into the few things
// that need a human, worst first, each with a plain sentence, the engine's own hint and a link:
//   1. the engine has stopped reporting (everything else on the page is then stale)
//   2. an alert channel is failing to deliver (legs[].broken in notifications.json)
//   3. open serious problems (sev1/sev2), new ones before those carried over from earlier days
//   4. alerts held back because the daily alert budget ran out, and pages still waiting
//   5. services auto-fix has given up on or is holding
//   6. security warnings (pending updates, stale images, ...)
// Read-only. Serious incidents are deliberately not acknowledgeable (see Incidents), so there is no
// acknowledge button here; each item links to where it can be dealt with.
import { Trans, useLingui } from "@lingui/react/macro"
import { getPagePath } from "@nanostores/router"
import { memo, useMemo, useState } from "react"
import { $router, Link } from "@/components/router"
import { cn } from "@/lib/utils"
import { dotFor, dur, useMaintenanceFile } from "@/lib/maintenance"

type Incident = {
	id?: string
	task?: string
	title?: string
	severity?: string
	status?: string
	since?: number
	summary?: string
	cause_hint?: string
}
type Notes = {
	counts?: Record<string, Record<string, number>>
	legs?: Record<string, { ok?: number; fails?: number; last_fail?: number | null; broken?: boolean }>
	waiting?: { pages?: number; texts?: number }
	recent?: { ts?: number; kind?: string; ok?: boolean; skipped?: string; note?: string }[]
}
type AutofixService = { name?: string; state?: string; detail?: string; hold?: { reason?: string } | null }
type Security = { findings?: { severity?: string; title?: string; detail?: string }[] }
type Overview = { generated_at?: number }

export type Need = {
	key: string
	tone: "crit" | "warn"
	title: string
	what: string
	hint?: string
	age?: string
	route: string
}

const STALE_S = 15 * 60
const DAY_S = 86400
const SERIOUS = new Set(["sev1", "sev2"])
const isOpen = (i: Incident) => i.status !== "resolved" && i.status !== "closed"

/** The engine's cause hint, trimmed to its first useful sentence(s) and without incident cross-references. */
const tidyHint = (h?: string) => {
	if (!h) return undefined
	const clean = h.replace(/\s*\(see INC-[^)]*\)/g, "").trim()
	const parts = clean.split(/(?<=\.)\s+/)
	let out = ""
	for (const p of parts) {
		if ((out + p).length > 190) break
		out = out ? `${out} ${p}` : p
	}
	return out || clean.slice(0, 190)
}

export function useNeeds(): { needs: Need[]; ready: boolean } {
	const { t } = useLingui()
	const overview = useMaintenanceFile<Overview>("overview.json")
	const incFile = useMaintenanceFile<{ open?: Incident[] }>("incidents.json")
	const notes = useMaintenanceFile<Notes>("notifications.json")
	const autofix = useMaintenanceFile<{ services?: AutofixService[] }>("autofix.json")
	const security = useMaintenanceFile<Security>("security.json")

	return useMemo(() => {
		const now = Date.now() / 1000
		const out: Need[] = []

		// 1. a silent engine makes every other number on the page stale
		const age = overview?.generated_at ? now - overview.generated_at : 0
		if (age > STALE_S) {
			out.push({
				key: "stale",
				tone: "crit",
				title: t`The maintenance engine has stopped reporting`,
				what: t`Nothing has been published for ${dur(age)}, so checks, incidents and this page are out of date.`,
				hint: t`Check the homelab-maint timers and the Pipeline health page.`,
				route: "health",
			})
		}

		// 2. a channel whose last delivery failed
		for (const [leg, l] of Object.entries(notes?.legs ?? {})) {
			if (!l.broken) continue
			out.push({
				key: `leg-${leg}`,
				tone: "crit",
				title: t`${leg.toUpperCase()} alerts are not getting through`,
				what: t`The last ${leg} delivery failed, so you may not be paged.`,
				hint: t`See the delivery log on the Maintenance page.`,
				age: l.last_fail ? dur(now - l.last_fail) : undefined,
				route: "maintenance",
			})
		}

		// 3. open serious problems: new ones first, then the long-running
		const serious = (incFile?.open ?? [])
			.filter((i) => SERIOUS.has(i.severity ?? "") && isOpen(i))
			.sort((a, b) => {
				const ca = (a.since ?? now) < now - DAY_S ? 1 : 0
				const cb = (b.since ?? now) < now - DAY_S ? 1 : 0
				return ca - cb || (a.severity ?? "").localeCompare(b.severity ?? "") || (b.since ?? 0) - (a.since ?? 0)
			})
		for (const i of serious) {
			const old = (i.since ?? now) < now - DAY_S
			out.push({
				key: i.id ?? `inc-${i.title}`,
				tone: i.severity === "sev1" ? "crit" : "warn",
				title: old ? t`${i.title ?? ""}: still open` : (i.title ?? ""),
				what: i.summary ?? "",
				hint: tidyHint(i.cause_hint),
				age: i.since ? dur(now - i.since) : undefined,
				route: "incidents",
			})
		}

		// 4. alerts the budget held back, and pages still queued
		const recent = (notes?.recent ?? []).filter((r) => r.ts && now - r.ts <= DAY_S)
		const held = recent.filter((r) => r.skipped === "budget")
		const waiting = notes?.waiting?.pages ?? 0
		if (held.length || waiting) {
			const budget = held[0]?.note?.match(/\((\d+)\)/)?.[1]
			out.push({
				key: "budget",
				tone: "warn",
				title: held.length ? t`${held.length} alerts held back today` : t`${waiting} pages waiting to send`,
				what: held.length
					? budget
						? t`The daily alert budget (${budget}) ran out, so later alerts were logged but not sent.`
						: t`The daily alert budget ran out, so later alerts were logged but not sent.`
					: t`They go out when the next delivery window opens.`,
				hint:
					held.length && waiting
						? t`${waiting} pages are still queued. If this happens most days, the budget is too small or one check is too noisy.`
						: t`If this happens most days, the budget is too small or one check is too noisy.`,
				route: "maintenance",
			})
		}

		// 5. auto-fix gave up, is failing, or is held
		for (const s of autofix?.services ?? []) {
			if (!["gave-up", "failing", "held"].includes(s.state ?? "")) continue
			out.push({
				key: `af-${s.name}`,
				tone: s.state === "held" ? "warn" : "crit",
				title:
					s.state === "held"
						? t`Auto-fix is held for ${s.name ?? ""}`
						: t`Auto-fix could not bring back ${s.name ?? ""}`,
				what: s.hold?.reason ?? s.detail ?? "",
				route: "maintenance",
			})
		}

		// 6. security warnings, folded into one item
		const sec = (security?.findings ?? []).filter((f) => f.severity === "crit" || f.severity === "warn")
		if (sec.length) {
			out.push({
				key: "security",
				tone: sec.some((f) => f.severity === "crit") ? "crit" : "warn",
				title: sec.length === 1 ? (sec[0].title ?? "") : t`${sec.length} security warnings`,
				what: sec
					.slice(0, 3)
					.map((f) => f.title)
					.join(" · "),
				route: "maintenance",
			})
		}

		return { needs: out, ready: !!overview || !!incFile }
	}, [overview, incFile, notes, autofix, security, t])
}

const SHOWN = 4

export const NeedsYou = memo(function NeedsYou() {
	const { needs, ready } = useNeeds()
	const [all, setAll] = useState(false)
	if (!ready) return null

	if (!needs.length) {
		return (
			<div className="surface border border-border/60 bg-card mb-4 px-5 py-3 flex items-center gap-3 text-sm">
				<span className={cn("block size-2.5 rounded-full", dotFor("ok"))} />
				<span>
					<Trans>Nothing needs you right now.</Trans>
				</span>
			</div>
		)
	}

	const shown = all ? needs : needs.slice(0, SHOWN)
	return (
		<section className="surface border border-border/60 bg-card mb-4 p-4 sm:p-5">
			<div className="flex items-baseline gap-3 mb-2">
				<h2 className="eyebrow">
					<Trans>Needs you</Trans>
				</h2>
				<span className="numeral text-2xl leading-none">{needs.length}</span>
			</div>
			<ol className="grid gap-2 md:grid-cols-2">
				{shown.map((n) => (
					<li key={n.key}>
						<Link
							href={getPagePath($router, n.route as "incidents")}
							className={cn(
								"group flex h-full gap-3 rounded-xl border px-4 py-3 transition-colors",
								n.tone === "crit"
									? "border-red-500/30 bg-red-500/[0.06] hover:border-red-500/60"
									: "border-amber-500/25 bg-amber-500/[0.05] hover:border-amber-500/50"
							)}
						>
							<span className={cn("mt-1.5 block size-2.5 shrink-0 rounded-full", dotFor(n.tone))} />
							<span className="min-w-0 flex-1">
								<span className="flex items-baseline gap-2">
									<span className="font-medium leading-snug">{n.title}</span>
									{n.age ? (
										<span className="ms-auto shrink-0 text-xs tabular-nums text-muted-foreground">{n.age}</span>
									) : null}
								</span>
								{n.what ? (
									<span className="mt-0.5 block text-sm text-muted-foreground line-clamp-2">{n.what}</span>
								) : null}
								{n.hint ? (
									<span className="mt-1.5 block text-xs text-foreground/70 line-clamp-3">
										<span className="text-primary">→ </span>
										{n.hint}
									</span>
								) : null}
							</span>
						</Link>
					</li>
				))}
			</ol>
			{needs.length > SHOWN ? (
				<button
					type="button"
					onClick={() => setAll((v) => !v)}
					className="mt-3 text-xs text-muted-foreground hover:text-foreground"
				>
					{all ? <Trans>Show fewer</Trans> : <Trans>Show {needs.length - SHOWN} more</Trans>}
				</button>
			) : null}
		</section>
	)
})
