import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Self-hosted variable fonts: no third-party font requests from visitors.
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/global.css";
import "./styles/roadmap.css";
import RoadmapPage from "./roadmap/RoadmapPage";

// Hidden page like /pulse: own entry and bundle, noindexed, unlinked.
createRoot(document.getElementById("roadmap-root")!).render(
  <StrictMode>
    <RoadmapPage />
  </StrictMode>,
);
