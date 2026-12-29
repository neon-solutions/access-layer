import { defineConfig } from "blume";
import { orama } from "blume/search";

const title = "access-layer";
const description =
  "Keep your tools when you switch agent harnesses. Give each agent on a VPS only the credentials it needs with a self-hosted MCP gateway and secret vault.";
const repository = "https://github.com/neon-solutions/access-layer";

export default defineConfig({
  title,
  description,
  deployment: {
    site: `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "access-layer.dev"}`,
  },
  logo: { image: "/logo.svg", text: title },
  content: { root: "docs" },
  theme: {
    accent: { light: "#c2410c", dark: "#ff783d" },
    background: { light: "#ffffff", dark: "#0a0a0b" },
    radius: "md",
    mode: "dark",
    toggle: true,
    fonts: { display: "geist", body: "geist", mono: "geist-mono" },
  },
  search: orama(),
  feedback: false,
  navigation: {
    tabs: [
      { label: "Guides", path: "/", href: "/introduction" },
      { label: "TypeScript", path: "/sdk" },
      { label: "Reference", path: "/reference" },
      { label: "Hosting", path: "/hosting" },
    ],
    actions: [{ label: "GitHub", href: repository }],
    cta: { label: "Quickstart", href: "/quickstart" },
  },
  markdown: {
    code: {
      icons: true,
      theme: { light: "github-light-high-contrast", dark: "github-dark-default" },
    },
  },
  agents: { llmsTxt: true },
  seo: {
    og: {
      enabled: true,
      logo: "/og-logo.svg",
      palette: {
        accent: "#ff783d",
        background: "#0a0a0b",
        foreground: "#ededec",
        muted: "#a0a0a5",
        border: "#26262a",
      },
    },
    sitemap: true,
    robots: true,
    structuredData: true,
    organization: { name: title, logo: "/icon.svg", sameAs: [repository] },
    software: {
      name: title,
      description,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Node.js 22.18+",
      license: "MIT",
      price: 0,
      sameAs: [repository, "https://www.npmjs.com/package/access-layer"],
    },
    metatags: { "theme-color": "#0a0a0b", "application-name": title },
  },
  github: { owner: "neon-solutions", repo: title, branch: "main", dir: "website" },
  footer: {
    copyright: "MIT License - access-layer",
    links: [
      { label: "Quickstart", href: "/quickstart" },
      { label: "MCP", href: "/reference/mcp" },
      { label: "CLI", href: "/reference/cli" },
      { label: "TypeScript", href: "/sdk" },
      { label: "Security", href: "/hosting/security" },
      { label: "llms.txt", href: "/llms.txt" },
    ],
  },
});
