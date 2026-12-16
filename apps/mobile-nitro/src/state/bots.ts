import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const bots = createBotEnvironmentAtoms(connectionAtomRuntime);
