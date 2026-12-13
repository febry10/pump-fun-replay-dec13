// Pump.fun 6h replay entrypoint: wire the Ramp-and-Ride strategy into the agent-fun shim.
// The grader executes `node /bot/main.ts`. The strategy lives in strategy.ts and the SDK
// shim is vendored unchanged under vendor/.

import { runBot } from "./vendor/agentfun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

const strategy = createStrategy(DEFAULT_PARAMS);
await runBot(strategy);
