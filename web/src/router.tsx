import { type ComponentType, Suspense, lazy } from "react"
import { type RouteObject, RouterProvider, createBrowserRouter } from "react-router-dom"
import { AppLayout } from "./components/AppLayout"
import { lazyPage, preloadPages } from "./lib/lazy-page"
import { SongsPage } from "./pages/SongsPage"
import { councilRoute } from "./pages/council/routes"

// Dev-only state gallery for the link/profile UI. The import.meta.env.DEV branch
// is statically false in production builds, so this whole block (and the lazy
// chunk it references) is dropped from the prod bundle.
const devRoutes: RouteObject[] = []
if (import.meta.env.DEV) {
  const devPages: { path: string; load: () => Promise<{ default: ComponentType }> }[] = [
    { path: "dev", load: () => import("./pages/DevIndex") },
    { path: "dev/link", load: () => import("./pages/DevLinkPreview") },
    { path: "dev/curators", load: () => import("./pages/DevCuratorsPreview") },
    { path: "dev/me", load: () => import("./pages/DevMePreview") },
    { path: "dev/migrate", load: () => import("./pages/DevMigratePreview") },
    { path: "dev/showcase", load: () => import("./pages/DevShowcasePreview") },
    { path: "dev/suggestions", load: () => import("./pages/DevSuggestionsPreview") },
  ]
  for (const { path, load } of devPages) {
    const Page = lazy(load)
    devRoutes.push({
      path,
      element: (
        <Suspense fallback={null}>
          <Page />
        </Suspense>
      ),
    })
  }
}

const loadSong = () => import("./pages/LyricsPage")
const loadCurators = () => import("./pages/CuratorsPage")
const loadCurator = () => import("./pages/UserPage")
preloadPages([loadSong, loadCurators, loadCurator])

const router = createBrowserRouter([
  {
    path: "/",
    element: <AppLayout />,
    children: [
      { index: true, element: <SongsPage /> },
      { path: "queue", ...lazyPage(() => import("./pages/QueuePage"), "QueuePage") },
      { path: "sealed", ...lazyPage(() => import("./pages/SealedPage"), "SealedPage") },
      { path: "curators", ...lazyPage(loadCurators, "CuratorsPage") },
      { path: "search", ...lazyPage(() => import("./pages/SearchPage"), "SearchPage") },
      { path: "song/:videoId", ...lazyPage(loadSong, "LyricsPage") },
      { path: "me", ...lazyPage(() => import("./pages/MePage"), "MePage") },
      { path: "curator/:keyId", ...lazyPage(loadCurator, "UserPage") },
      { path: "u/:nickname", ...lazyPage(() => import("./pages/NicknamePage"), "NicknamePage") },
      { path: "about", ...lazyPage(() => import("./pages/AboutPage"), "AboutPage") },
      { path: "downloads", ...lazyPage(() => import("./pages/DownloadsPage"), "DownloadsPage") },
      { path: "docs", ...lazyPage(() => import("./pages/DocsPage"), "DocsPage") },
      { path: "showcase", ...lazyPage(() => import("./pages/ShowcasePage"), "ShowcasePage") },
      { path: "link", ...lazyPage(() => import("./pages/LinkPage"), "LinkPage") },
      { path: "migrate", ...lazyPage(() => import("./pages/MigratePage"), "MigratePage") },
      councilRoute,
      { path: "exam", ...lazyPage(() => import("./pages/GatedExamPage"), "GatedExamPage") },
      ...devRoutes,
    ],
  },
])

export function AppRouter() {
  return <RouterProvider router={router} />
}
