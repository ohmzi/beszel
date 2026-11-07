// ops-safety: GET /safety (request "state", trigger load) -> data.state.*; footprint 3x2 board tracks (212 px each).
// Lines starting with // are build-time comments and are stripped. Rules: widgets/CONVENTIONS.md.
// Fed by crash-guard's public/autofix.json (every minute) and public/security.json (every 6 h), not by status.json.
<Stack gap={7} p={2} style={{opacity:data.state.stale?0.55:1}}>
<Group justify="space-between" align="center" wrap="nowrap" gap={8}>
<Group gap={7} wrap="nowrap" align="center">
<ColorSwatch color={"var(--mantine-color-"+(data.state.c||"gray")+"-"+(data.state.c==="red"?6:5)+")"} size={8} withShadow={false} />
<Text fz={11} fw={800} tt="uppercase" lts="0.18em">Safety</Text>
</Group>
<Group gap={5} wrap="nowrap">
{data.state.stale&&<Badge size="xs" radius="sm" variant="filled" color="gray">{data.state.ago&&data.state.ago!=="never"?"stale "+data.state.ago:"no data"}</Badge>}
<Badge size="xs" radius="sm" variant="light" color={data.state.c||"gray"} c={"light-dark(color-mix(in srgb,var(--mantine-color-"+(data.state.c||"gray")+"-9),#000 30%),var(--mantine-color-"+(data.state.c||"gray")+"-light-color))"}>{data.state.head||"no data"}</Badge>
</Group>
</Group>
{status.state?.ok===false&&<Text fz={11} c="light-dark(color-mix(in srgb,var(--mantine-color-red-9),#000 30%),var(--mantine-color-red-5))" lineClamp={2}>{"ops service: "+(status.state.error||"no response")}</Text>}
{data.state.error&&<Text fz={11} c="light-dark(color-mix(in srgb,var(--mantine-color-orange-9),#000 30%),var(--mantine-color-orange-5))" lineClamp={2}>{data.state.error}</Text>}
<Group gap={7} wrap="nowrap" align="flex-start">
<ColorSwatch color={"var(--mantine-color-"+(data.state.af_c||"gray")+"-"+(data.state.af_c==="red"?6:5)+")"} size={8} withShadow={false} mt={4} />
<Stack gap={0} style={{flex:1,minWidth:0}}>
<Text fz={10} fw={700} c="dimmed" tt="uppercase" lts="0.1em">Auto-fix</Text>
<Text fz={12} lh={1.25} lineClamp={2}>{data.state.af_line||"no data"}</Text>
</Stack>
</Group>
<Group gap={7} wrap="nowrap" align="flex-start">
<ColorSwatch color={"var(--mantine-color-"+(data.state.sec_c||"gray")+"-"+(data.state.sec_c==="red"?6:5)+")"} size={8} withShadow={false} mt={4} />
<Stack gap={0} style={{flex:1,minWidth:0}}>
<Text fz={10} fw={700} c="dimmed" tt="uppercase" lts="0.1em">Security</Text>
<Text fz={12} lh={1.25}>{data.state.sec_line||"no data"}</Text>
<Text fz={11} c="dimmed" lh={1.25} lineClamp={2}>{data.state.worst}</Text>
</Stack>
</Group>
</Stack>
