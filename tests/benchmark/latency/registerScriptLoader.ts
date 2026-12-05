/**
 * Preload for latency bench workers (#1143): makes `src/scripts/**\/*.js`
 * imports evaluate to the script source string, as the tsup bundle and
 * vitest already do. `runBench.ts` passes this file to the worker with
 * `node --import tsx --import <this file>`; without it the worker dies on
 * its first import of `JxaTransport`.
 */

import { registerHooks } from "node:module";
import { scriptInlinerNodeHooks } from "../../../src/scripts/scriptLoader.js";

registerHooks(scriptInlinerNodeHooks() as Parameters<typeof registerHooks>[0]);
