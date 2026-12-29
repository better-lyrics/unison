import { lazyPage } from "@/lib/lazy-page"
import type { RouteObject } from "react-router-dom"

type CouncilPage = keyof typeof import("./pages")

// One chunk for the whole dashboard, so tabs switch at once after the first load.
const page = (name: CouncilPage) => lazyPage(() => import("./pages"), name)

export const councilRoute = {
  path: "council",
  ...page("CouncilLayout"),
  handle: { width: "wide" },
  children: [
    { index: true, ...page("CouncilOverviewPage") },
    { path: "queue", ...page("CouncilQueuePage") },
    { path: "edits", ...page("CouncilEditsPage") },
    { path: "metadata", ...page("CouncilMetadataPage") },
    { path: "flags", ...page("CouncilFlagsPage") },
    { path: "bookmarks", ...page("CouncilBookmarksPage") },
    { path: "applicants", ...page("CouncilApplicantsPage") },
    { path: "activity", ...page("CouncilActivityPage") },
    { path: "members", ...page("CouncilMembersPage") },
  ] as RouteObject[],
} satisfies RouteObject
