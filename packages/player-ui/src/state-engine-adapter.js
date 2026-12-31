/*
 * Player UI adapter for the isolated state engine (chart `clientPlayer`).
 *
 * The adapter maps player/hls/video/control events to the runtime reducer and
 * turns the chart's effects into calls to the player's existing functions via
 * a transport/executor. Strategies describe the visible surface (chrome,
 * loading, seek guard) and intents; they never decide a transition.
 *
 * The state-engine module stays isolated: this bridge imports it, never the
 * other way around. With `options.stateEngine` off the player does not create
 * this adapter and keeps the legacy path.
 */

import clientPlayerChart from '../../state-engine/contract/charts/client-player.json' with { type: 'json' };
import {
  createDefinition,
  createRuntime,
  createStrategies,
  playerStrategies,
} from '../../state-engine/js/src/index.js';

export const PLAYER_CHART_ID = 'clientPlayer';

export const PLAYER_EVENT_TYPES = Object.freeze([
  'LOAD',
  'MANIFEST_READY',
  'PLAY',
  'PAUSE',
  'SEEK',
  'SEGMENT_PENDING',
  'SEGMENT_READY',
  'BUFFER_EMPTY',
  'BUFFER_READY',
  'FAILED',
  'ENDED',
  'DISPOSE',
]);

export const PLAYER_EFFECT_OPS = Object.freeze([
  'load-source',
  'start-load',
  'send-seek-demand',
  'refresh-loading',
  'stop-session',
]);

export const PLAYER_DEFINITION = createDefinition({ charts: [clientPlayerChart] });
export const PLAYER_STRATEGY_REGISTRY = createStrategies(playerStrategies);

const ACTION_NAMES = Object.freeze({
  'load-source': 'loadSource',
  'start-load': 'startLoad',
  'send-seek-demand': 'sendSeekDemand',
  'refresh-loading': 'refreshLoading',
  'stop-session': 'stopSession',
  'prefetch-segment': 'prefetchSegment',
});

/* Internal marker: actions that complete synchronously and produce no response
   event settle as a rejected promise so the runtime releases the channel
   without dispatching a malformed event. The rejection never escapes. */
const LOCAL_EFFECT = Object.freeze({ local: true });

export class PlayerIntentError extends Error {
  constructor(statePath, intentName) {
    super(`Intent "${intentName}" is not available in state ${statePath}`);
    this.name = 'PlayerIntentError';
    this.code = 'INTENT_NOT_FOUND';
    this.state = statePath;
    this.intent = intentName;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asResponseEvent(value) {
  if (isObject(value) && typeof value.type === 'string' && value.type.length > 0) {
    return value;
  }
  throw LOCAL_EFFECT;
}

/* Executes chart effects by name against the player surface:
 *   load-source      -> actions.loadSource
 *   start-load       -> actions.startLoad
 *   send-seek-demand -> actions.sendSeekDemand
 *   refresh-loading  -> actions.refreshLoading
 *   stop-session     -> actions.stopSession
 * An action may return a response event (or a promise for one) to re-enter
 * the runtime; a synchronous/void local effect settles without a response. */
export function createPlayerTransport(actions = {}) {
  if (!isObject(actions)) {
    throw new TypeError('createPlayerTransport requires an actions object');
  }
  function send(effect, context = {}) {
    if (!isObject(effect) || typeof effect.op !== 'string' || effect.op.length === 0) {
      return Promise.reject(new TypeError('Player transport requires an effect with op'));
    }
    const name = ACTION_NAMES[effect.op] || effect.op;
    const action = actions[name] || actions[effect.op];
    if (typeof action !== 'function') {
      return Promise.reject(new Error(`No player action for effect op: ${effect.op}`));
    }
    const callContext = {
      signal: context.signal,
      epochId: context.epochId,
      key: context.key,
      channel: context.channel,
    };
    let result;
    try {
      result = action(effect, callContext);
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(result).then(asResponseEvent);
  }
  return Object.freeze({ send });
}

function normalizeEvent(input, payload, epochId) {
  if (isObject(input)) {
    const event = { type: input.type };
    if (Object.hasOwn(input, 'payload')) event.payload = input.payload;
    if (Object.hasOwn(input, 'epochId')) event.epochId = input.epochId;
    return event;
  }
  const event = { type: String(input) };
  if (payload !== undefined) event.payload = payload;
  if (epochId !== undefined) event.epochId = epochId;
  return event;
}

export function createStateEngineAdapter(options = {}) {
  if (!isObject(options)) {
    throw new TypeError('createStateEngineAdapter requires an options object');
  }
  const definition = options.definition || PLAYER_DEFINITION;
  const chartId = options.chartId || PLAYER_CHART_ID;
  const strategies = options.strategies || PLAYER_STRATEGY_REGISTRY;
  const providedTransport = options.transport || createPlayerTransport(options.actions || {});
  if (!isObject(providedTransport) || typeof providedTransport.send !== 'function') {
    throw new TypeError('createStateEngineAdapter requires a transport with send() or actions');
  }

  let stopSessionSent = false;
  const transport = {
    send(effect, context) {
      if (effect && effect.op === 'stop-session') stopSessionSent = true;
      return providedTransport.send(effect, context);
    },
  };

  const runtime = createRuntime({
    definition,
    chartId,
    transport,
    clock: options.clock,
    observer: options.observer,
    id: options.id || 'liveplay-player',
  });

  let disposed = false;

  function dispatch(input, payload, epochId) {
    return runtime.dispatch(normalizeEvent(input, payload, epochId));
  }

  function getState() {
    return runtime.getState();
  }

  function view() {
    return strategies.render(runtime.getState());
  }

  function strategy() {
    return strategies.resolve(runtime.getState().value);
  }

  function intents() {
    return Object.keys(strategy().intents);
  }

  function intent(name, payload) {
    const state = runtime.getState();
    const strategyValue = strategies.resolve(state.value);
    const createIntent = strategyValue.intents[name];
    if (typeof createIntent !== 'function') {
      throw new PlayerIntentError(state.value, name);
    }
    return createIntent(payload);
  }

  function dispatchIntent(name, payload) {
    return dispatch(intent(name, payload));
  }

  function chromeView() {
    return view();
  }

  function loadingView() {
    const current = view();
    return {
      visible: current.spinner === true,
      spinner: current.spinner === true,
      status: current.status,
    };
  }

  function seekView() {
    const current = view();
    const status = current.status;
    return {
      canSeek: current.canSeek === true,
      pending: status === 'seeking' || status === 'waiting',
    };
  }

  function activeChannels() {
    return runtime.activeChannels();
  }

  function subscribe(fn) {
    return runtime.subscribe(fn);
  }

  function sendStopSessionFallback() {
    const state = runtime.getState();
    const effect = {
      op: 'stop-session',
      channel: 'session',
      key: 'session',
      args: {},
      epochId: state.epochId,
    };
    const controller = new AbortController();
    try {
      const pending = providedTransport.send(effect, {
        signal: controller.signal,
        epochId: effect.epochId,
        key: effect.key,
        channel: effect.channel,
      });
      if (pending && typeof pending.then === 'function') {
        pending.then(() => undefined, () => undefined);
      }
    } catch (error) {
      /* teardown never throws back into the host */
    }
    stopSessionSent = true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopSessionSent = false;
    runtime.dispose();
    // DISPOSE from `seeking` is rejected by the chart when payload.position is
    // absent (the state exit derives the seek key from it). The channels were
    // still cancelled/cleared by runtime.dispose(); make stop-session happen
    // exactly once even on that path.
    if (!stopSessionSent) sendStopSessionFallback();
  }

  return Object.freeze({
    dispatch,
    emit: dispatch,
    getState,
    view,
    strategy,
    intents,
    intent,
    dispatchIntent,
    chromeView,
    loadingView,
    seekView,
    activeChannels,
    subscribe,
    dispose,
    isDisposed: () => disposed,
    runtime,
    transport: providedTransport,
    definition,
    chartId,
    strategies,
  });
}
