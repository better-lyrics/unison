import { PageLoadFailed } from "@/components/PageLoadFailed"
import type { ComponentType } from "react"
import type { RouteObject } from "react-router-dom"

const PRELOAD_DELAY_MS = 1000

/** Route fields that load a page's code on first visit; the app shell shows meanwhile. */
export function lazyPage<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
): Pick<RouteObject, "lazy" | "hydrateFallbackElement"> {
  return {
    lazy: async () => {
      try {
        return { Component: (await load())[name] }
      } catch (error) {
        console.error("Could not load the page code", error)
        // A page, not a throw, so the address still changes and a reload opens the page that was asked for.
        return { Component: PageLoadFailed }
      }
    },
    hydrateFallbackElement: <></>,
  }
}

/** Fetches the likely next pages once the current one has loaded, so opening them does not wait. */
export function preloadPages(loads: (() => Promise<unknown>)[]): void {
  window.addEventListener("load", () => {
    setTimeout(() => Promise.allSettled(loads.map((load) => load())), PRELOAD_DELAY_MS)
  })
}
