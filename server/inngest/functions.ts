import { runNegotiation } from "./negotiation";
import { ping } from "./system";

/** Every Inngest function the app serves. Modules add theirs here. */
export const functions = [ping, runNegotiation];
