import type { UiAsset } from "./ui.ts";

/** The build replaces this module with the files of the web app. */
export const assets: Readonly<Record<string, UiAsset>> = {};
