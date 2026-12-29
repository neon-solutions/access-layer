# access-layer documentation

Run these commands in this directory with Node.js 24. The website has its own lockfile.

```sh
pnpm install --frozen-lockfile
pnpm run dev
```

Edit guides in `docs/`, the home page in `pages/index.astro` and the grant builder in `islands/GrantBuilder.tsx`. Run `pnpm run check` to validate the content, build the static site in `dist/` and audit the output.

Deploy this directory as a standalone Vercel project with the build command `pnpm run build` and output directory `dist`. The production URL sets the canonical links, sitemap and URLs in `llms.txt`.

## Grant builder

Change the tool, repository, duration and approval mode. Check that the copied JSON reflects each selection at desktop and phone widths.

| Desktop                                                          | Phone                                               |
| ---------------------------------------------------------------- | --------------------------------------------------- |
| ![Grant builder next to the quickstart](screenshots/desktop.png) | ![Grant builder on a phone](screenshots/mobile.png) |
