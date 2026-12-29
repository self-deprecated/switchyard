// The detached runner as the connector's own command runs it (`codex-turn`), alone.
import { runCodexTurn } from "../../../src/codex/turn.ts";
process.exit(await runCodexTurn());
