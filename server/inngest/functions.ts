import { runNegotiation } from "./negotiation";
import { onPoCreated } from "./purchasing";
import { ping } from "./system";

/** Every Inngest function the app serves. Modules add theirs here. */
export const functions = [ping, runNegotiation, onPoCreated];
