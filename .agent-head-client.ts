import { Inngest } from "inngest";
import { env } from "../env";

/** One Inngest app for the whole monolith. Functions live next to the module that owns them. */
export const inngest = new Inngest({ id: "amberosmini", isDev: env.INNGEST_DEV });
