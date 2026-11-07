import { useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { memo, Suspense, useEffect } from "react"
import SystemsTable from "@/components/systems-table/systems-table"
import SystemDetail from "@/components/routes/system"
import { LivePanels } from "@/components/live-panels"
import { DayDial } from "@/components/day-dial"
import { NeedsYou } from "@/components/needs-you"
import { FooterRepoLink } from "@/components/footer-repo-link"
import { $systems } from "@/lib/stores"

// Ohmz fork: with a single system the home screen IS that system's detail page, so opening the
// dashboard lands straight on the graphs. With more than one system the table stays the home.
export default memo(() => {
	const { t } = useLingui()
	const systems = useStore($systems)
	const solo = systems.length === 1 ? systems[0] : null

	useEffect(() => {
		document.title = "OhmzMaintainer"
	}, [t, solo])

	if (solo) {
		return (
			<>
				<NeedsYou />
				<DayDial />
				<SystemDetail id={solo.id} />
				<LivePanels />
				{/* the true end of the page, so the feed below the charts is clearly finished */}
				<div className="pb-10" />
				<FooterRepoLink />
			</>
		)
	}

	return (
		<>
			<NeedsYou />
			<DayDial />
			<Suspense>
				<SystemsTable />
			</Suspense>
			<FooterRepoLink />
		</>
	)
})
