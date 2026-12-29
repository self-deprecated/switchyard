// What `switchyard grok-turn` runs, for tests that don't go through the whole command line.
import { runGrokTurn } from "../../../src/cursor/turn.ts";
if (process.argv[2] !== "grok-turn") process.exit(64);
process.exit(await runGrokTurn());
