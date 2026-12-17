import { Inngest } from "inngest";
import { env } from "../env";
import { isPublishedApp } from "../host";

/**
 * One Inngest app for the whole monolith. Functions live next to the module that owns them.
 * The published host is never the unsigned dev server: local `bun dev` still is.
 */
export const inngest = new Inngest({ id: "amberosmini", isDev: isPublishedApp() ? false : env.INNGEST_DEV });

/** Shown when the host has no Inngest dev server and no Inngest event key. */
export const INNGEST_REQUIRED_MESSAGE =
  "The negotiation workflow needs Inngest. Upload, catalog match, and quotation review still work.";

/** Local dev talks to the Inngest dev server. A hosted app needs INNGEST_EVENT_KEY. */
export function inngestWorkflowAvailable(): boolean {
  if (env.INNGEST_DEV) return true;
  return (process.env.INNGEST_EVENT_KEY?.trim() ?? "") !== "";
}

type SendEvent = (payload: Parameters<typeof inngest.send>[0]) => ReturnType<typeof inngest.send>;

const realSend: SendEvent = (payload) => inngest.send(payload);

/** Real `inngest.send` by default; tests without a dev server replace this. */
let sendImpl: SendEvent = realSend;

/** Emits an event through the (possibly stubbed) Inngest client. */
export const sendEvent: SendEvent = (payload) => sendImpl(payload);

/** Replace event delivery (unit tests have no Inngest process). Pass null to restore. */
export function setSendEvent(fn: SendEvent | null): void {
  sendImpl = fn ?? realSend;
}
