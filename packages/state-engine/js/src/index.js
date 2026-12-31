// Public surface of the state-engine JavaScript package.
// The frozen export list is explicit: any new symbol must be reviewed and
// documented in docs/state-engine/api.md (and listed in README.md).

export {
  StatechartError,
  createDefinition,
  loadDefinition,
  statePath,
  validateStatechart,
} from "./definition.js";

export { createInitialState, createReducer } from "./reducer.js";
export { bumpEpoch, isCurrentEpoch } from "./epoch.js";
export { createCancellationRegistry } from "./cancellation.js";
export { createObserver } from "./observer.js";
export { createRuntime } from "./runtime.js";

export {
  StrategyNotFound,
  createStrategies,
  playerStrategies,
  serverStrategies,
} from "./strategies.js";

export {
  ProtocolError,
  parseCancel,
  parseRequest,
  parseResponse,
  serializeCancel,
  serializeRequest,
  serializeResponse,
  validateCancel,
  validateRequest,
  validateResponse,
} from "./protocol.js";
