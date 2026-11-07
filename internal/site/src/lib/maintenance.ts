import { useEffect, useState } from "react"
import { pb } from "./api"

// Ohmz fork: fetch one of the maintenance engine's published JSON files (proxied by the hub).
// Read-only; the hub allowlists the file names.
export function useMaintenanceFile<T = unknown>(name: string): T | null {
	const [data, setData] = useState<T | null>(null)
	useEffect(() => {
		let live = true
		const load = () =>
			pb
				// requestKey: null turns off PocketBase's auto-cancel: two components reading the same file at
				// once (e.g. the home dial and the Needs-you card) would otherwise cancel each other every poll
				.send<T>(`/api/beszel/maintenance/file?name=${encodeURIComponent(name)}`, { method: "GET", requestKey: null })
				.then((d) => live && setData(d))
				.catch(() => {})
		load()
		const t = setInterval(load, 30000)
		return () => {
			live = false
			clearInterval(t)
		}
	}, [name])
	return data
}

// Ohmz fork: fetch one published maintenance report (daily / weekly) by id.
export function useMaintenanceReport<T = unknown>(id: string): T | null {
	const [data, setData] = useState<T | null>(null)
	useEffect(() => {
		let live = true
		pb.send<T>(`/api/beszel/maintenance/report?id=${encodeURIComponent(id)}`, { method: "GET", requestKey: null })
			.then((d) => live && setData(d))
			.catch(() => {})
		return () => {
			live = false
		}
	}, [id])
	return data
}

export const DOT: Record<string, string> = {
	ok: "bg-green-500 shadow-[0_0_10px_-1px] shadow-green-500/70",
	info: "bg-blue-500 shadow-[0_0_10px_-1px] shadow-blue-500/70",
	warn: "bg-yellow-500 shadow-[0_0_10px_-1px] shadow-yellow-500/70",
	crit: "bg-red-500 shadow-[0_0_10px_-1px] shadow-red-500/70",
	error: "bg-red-600 shadow-[0_0_10px_-1px] shadow-red-600/70",
	skipped: "bg-muted-foreground/50",
	open: "bg-red-500 shadow-[0_0_10px_-1px] shadow-red-500/70",
	acknowledged: "bg-muted-foreground",
	pending: "bg-yellow-500 shadow-[0_0_10px_-1px] shadow-yellow-500/70",
	observe: "bg-blue-500 shadow-[0_0_10px_-1px] shadow-blue-500/70",
	retired: "bg-green-500 shadow-[0_0_10px_-1px] shadow-green-500/70",
	"dry-run": "bg-blue-500 shadow-[0_0_10px_-1px] shadow-blue-500/70",
	done: "bg-green-500 shadow-[0_0_10px_-1px] shadow-green-500/70",
	failed: "bg-red-500 shadow-[0_0_10px_-1px] shadow-red-500/70",
	refused: "bg-muted-foreground",
	closed: "bg-muted-foreground",
	failing: "bg-red-500 shadow-[0_0_10px_-1px] shadow-red-500/70",
	"gave-up": "bg-red-600 shadow-[0_0_10px_-1px] shadow-red-600/70",
	held: "bg-yellow-500 shadow-[0_0_10px_-1px] shadow-yellow-500/70",
	paused: "bg-yellow-500 shadow-[0_0_10px_-1px] shadow-yellow-500/70",
}

export const dotFor = (s?: string) => DOT[s ?? ""] ?? "bg-muted-foreground/50"

export function when(ts?: number | null): string {
	if (!ts) return ""
	const diff = Math.round(Date.now() / 1000 - ts)
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
	if (Math.abs(diff) < 3600) return rtf.format(-Math.round(diff / 60), "minute")
	if (Math.abs(diff) < 86400) return rtf.format(-Math.round(diff / 3600), "hour")
	return rtf.format(-Math.round(diff / 86400), "day")
}

export const bytes = (n?: number) => {
	if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "-"
	const u = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]
	let i = 0
	while (n >= 1024 && i < u.length - 1) {
		n /= 1024
		i++
	}
	return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${u[i]}`
}

export const dur = (s?: number) => {
	if (typeof s !== "number" || !Number.isFinite(s) || s < 0) return "-"
	if (s < 90) return `${Math.round(s)}s`
	if (s < 5400) return `${Math.round(s / 60)} min`
	if (s < 172800) return `${Math.round(s / 3600)} h`
	return `${Math.round(s / 86400)} d`
}
