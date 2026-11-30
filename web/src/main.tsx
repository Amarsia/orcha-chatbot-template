import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/newsreader";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { appConfig } from "@/config/app";
import { ChatApp } from "@/web/src/components/chat-app";
import { ThemeProvider } from "@/web/src/components/theme-provider";

document.title = appConfig.name;
const descMeta = document.querySelector('meta[name="description"]');
if (descMeta) descMeta.setAttribute("content", appConfig.description);
const iconLink = document.querySelector('link[rel="icon"]');
if (iconLink) iconLink.setAttribute("href", appConfig.icon);

const rootStyle = document.documentElement.style;
rootStyle.setProperty("--config-accent", appConfig.colors.accent);
rootStyle.setProperty("--config-accent-hover", appConfig.colors.accentHover);
rootStyle.setProperty("--config-light-bg", appConfig.colors.lightBackground);
rootStyle.setProperty("--config-light-sidebar", appConfig.colors.lightSidebar);
rootStyle.setProperty("--config-dark-bg", appConfig.colors.darkBackground);
rootStyle.setProperty("--config-dark-sidebar", appConfig.colors.darkSidebar);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider defaultTheme={appConfig.theme}>
      <ChatApp />
    </ThemeProvider>
  </StrictMode>,
);
