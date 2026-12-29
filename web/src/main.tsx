import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import { reloadOnStaleBuild } from "./lib/stale-build"
import "./index.css"

reloadOnStaleBuild()

const root = document.getElementById("root")
if (!root) throw new Error("root element not found")

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
