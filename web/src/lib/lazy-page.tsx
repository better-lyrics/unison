import type { ComponentType } from "react"
import type { RouteObject } from "react-router-dom"

/** Route fields that load a page's code on first visit; the app shell shows meanwhile. */
export function lazyPage<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
): Pick<RouteObject, "lazy" | "hydrateFallbackElement"> {
  return {
    lazy: async () => ({ Component: (await load())[name] }),
    hydrateFallbackElement: <></>,
  }
}
