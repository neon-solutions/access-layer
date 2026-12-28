import { createAccessLayer, optionsFromEnv } from "access-layer";
import { postgres } from "access-layer/storage/postgres";
import { ui } from "access-layer/ui";

const { ACCESS_LAYER_URL, DATABASE_URL } = process.env;
if (!ACCESS_LAYER_URL || !DATABASE_URL) throw new Error("Set ACCESS_LAYER_URL and DATABASE_URL");

const { fetch } = createAccessLayer({
  ...optionsFromEnv(process.env),
  baseUrl: ACCESS_LAYER_URL,
  storage: postgres({ url: DATABASE_URL }),
  ui,
});

export default { fetch };
