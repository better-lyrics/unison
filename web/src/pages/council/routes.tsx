import { lazyPage } from "@/lib/lazy-page"
import type { RouteObject } from "react-router-dom"

const tabs: (() => Promise<unknown>)[] = []

const tab = ((load, name) => {
  tabs.push(load)
  return lazyPage(load, name)
}) satisfies typeof lazyPage

// Fetches every tab with the layout, so tabs switch at once after the first load.
const loadLayout = () => {
  void Promise.allSettled(tabs.map((load) => load()))
  return import("./CouncilLayout")
}

export const councilRoute = {
  path: "council",
  ...lazyPage(loadLayout, "CouncilLayout"),
  handle: { width: "wide" },
  children: [
    { index: true, ...tab(() => import("./CouncilOverviewPage"), "CouncilOverviewPage") },
    { path: "queue", ...tab(() => import("./CouncilQueuePage"), "CouncilQueuePage") },
    { path: "edits", ...tab(() => import("./CouncilEditsPage"), "CouncilEditsPage") },
    { path: "metadata", ...tab(() => import("./CouncilMetadataPage"), "CouncilMetadataPage") },
    { path: "flags", ...tab(() => import("./CouncilFlagsPage"), "CouncilFlagsPage") },
    { path: "bookmarks", ...tab(() => import("./CouncilBookmarksPage"), "CouncilBookmarksPage") },
    { path: "applicants", ...tab(() => import("./CouncilApplicantsPage"), "CouncilApplicantsPage") },
    { path: "activity", ...tab(() => import("./CouncilActivityPage"), "CouncilActivityPage") },
    { path: "members", ...tab(() => import("./CouncilMembersPage"), "CouncilMembersPage") },
  ] as RouteObject[],
} satisfies RouteObject
