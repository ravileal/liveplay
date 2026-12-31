// Strict wire envelopes shared by the client runtime and server bridge:
// request {channel, key, epochId, event}, cancel {channel, epochId?} and
// response {event}. Pure and synchronous: no clock, random, timers or I/O.

import { parseStatechartJson } from "./definition.js";
import { cloneJsonValue, normalizeEpochId } from "./epoch.js";

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

const REQUEST_FIELDS = new Set(["channel", "key", "epochId", "event"]);
const CANCEL_FIELDS = new Set(["channel", "epochId"]);
const RESPONSE_FIELDS = new Set(["event"]);
const EVENT_FIELDS = new Set(["type", "epochId", "payload"]);

export class ProtocolError extends Error {
  constructor(code, path, message) {
    super(message || `Invalid protocol envelope: ${code} at ${path}`);
    this.name = "ProtocolError";
    this.code = code;
    this.path = path;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function fail(code, path, message) {
  throw new ProtocolError(code, path, message);
}

function requireField(object, field, missingPath = field) {
  if (!hasOwn(object, field)) {
    fail("MISSING_FIELD", missingPath, `Missing required field: ${missingPath}`);
  }
  return object[field];
}

function requireNonEmptyString(object, field, errorPath) {
  const value = requireField(object, field, errorPath);
  if (!isNonEmptyString(value)) {
    fail("INVALID_FIELD", errorPath, `${errorPath} must be a non-empty string`);
  }
  return value;
}

function normalizeEpochValue(value, errorPath) {
  const normalized = normalizeEpochId(value);
  if (normalized === null) {
    fail("INVALID_FIELD", errorPath, `${errorPath} must be a non-negative integer`);
  }
  return normalized;
}

function rejectUnknownFields(object, allowed, prefix) {
  const unknown = Object.keys(object)
    .filter((key) => !allowed.has(key))
    .sort();
  if (unknown.length > 0) {
    const field = unknown[0];
    const errorPath = prefix ? `${prefix}.${field}` : field;
    fail("UNKNOWN_FIELD", errorPath, `Unknown field: ${errorPath}`);
  }
}

function validateEvent(value, errorPath) {
  if (!isObject(value)) {
    fail("INVALID_FIELD", errorPath, `${errorPath} must be an object`);
  }
  const type = requireNonEmptyString(value, "type", `${errorPath}.type`);
  const event = { type };
  if (hasOwn(value, "epochId")) {
    event.epochId = normalizeEpochValue(value.epochId, `${errorPath}.epochId`);
  }
  if (hasOwn(value, "payload")) {
    if (!isObject(value.payload)) {
      fail("INVALID_FIELD", `${errorPath}.payload`, `${errorPath}.payload must be an object`);
    }
    event.payload = cloneJsonValue(value.payload);
  }
  rejectUnknownFields(value, EVENT_FIELDS, errorPath);
  return event;
}

export function validateRequest(value) {
  if (!isObject(value)) {
    fail("INVALID_ENVELOPE", "$", "Request envelope must be an object");
  }
  const channel = requireNonEmptyString(value, "channel", "channel");
  const key = requireNonEmptyString(value, "key", "key");
  const epochId = normalizeEpochValue(requireField(value, "epochId"), "epochId");
  if (!hasOwn(value, "event")) {
    fail("MISSING_FIELD", "event", "Missing required field: event");
  }
  const event = validateEvent(value.event, "event");
  rejectUnknownFields(value, REQUEST_FIELDS, "");
  return { channel, key, epochId, event };
}

export function validateCancel(value) {
  if (!isObject(value)) {
    fail("INVALID_ENVELOPE", "$", "Cancel envelope must be an object");
  }
  const channel = requireNonEmptyString(value, "channel", "channel");
  const cancel = { channel };
  if (hasOwn(value, "epochId")) {
    cancel.epochId = normalizeEpochValue(value.epochId, "epochId");
  }
  rejectUnknownFields(value, CANCEL_FIELDS, "");
  return cancel;
}

export function validateResponse(value) {
  if (!isObject(value)) {
    fail("INVALID_ENVELOPE", "$", "Response envelope must be an object");
  }
  if (!hasOwn(value, "event")) {
    fail("MISSING_FIELD", "event", "Missing required field: event");
  }
  const event = validateEvent(value.event, "event");
  rejectUnknownFields(value, RESPONSE_FIELDS, "");
  return { event };
}

function parseJson(text, parser) {
  try {
    return parser(text);
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      (error.code === "INVALID_JSON" || error.code === "DUPLICATE_KEY")
    ) {
      throw new ProtocolError(error.code, error.path || "$", error.message);
    }
    throw error;
  }
}

function parseProtocolJson(text) {
  return parseJson(text, parseStatechartJson);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(result, key, {
        value: canonicalize(value[key]),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return result;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function parseRequest(text) {
  return validateRequest(parseProtocolJson(text));
}

export function parseCancel(text) {
  return validateCancel(parseProtocolJson(text));
}

export function parseResponse(text) {
  return validateResponse(parseProtocolJson(text));
}

export function serializeRequest(value) {
  return canonicalJson(validateRequest(value));
}

export function serializeCancel(value) {
  return canonicalJson(validateCancel(value));
}

export function serializeResponse(value) {
  return canonicalJson(validateResponse(value));
}
