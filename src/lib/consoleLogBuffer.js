import { EventEmitter } from "events";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config.js";

const consoleLevels = ["log", "info", "warn", "error", "debug"];

if (!global._consoleLogBufferState) {
  global._consoleLogBufferState = {
    logs: [],
    errorLogs: [],
    patched: false,
    originals: {},
    emitter: new EventEmitter(),
    errorEmitter: new EventEmitter(),
  };
  global._consoleLogBufferState.emitter.setMaxListeners(50);
  global._consoleLogBufferState.errorEmitter.setMaxListeners(50);
}

const state = global._consoleLogBufferState;

// Ensure emitter exists (handles hot reload with stale global)
if (!state.emitter) {
  state.emitter = new EventEmitter();
  state.emitter.setMaxListeners(50);
}
if (!state.errorEmitter) {
  state.errorEmitter = new EventEmitter();
  state.errorEmitter.setMaxListeners(50);
}
if (!state.errorLogs) {
  state.errorLogs = [];
}

// Strip a leading [HH:MM:SS] or [H:MM:SS] timestamp added by callers (e.g. logger.js)
// so the client can re-stamp it in the browser's local timezone.
const LEADING_TS_RE = /^\[\d{1,2}:\d{2}:\d{2}\]\s*/;

function toEntry(args) {
  const raw = args.map(formatArg).join(" ");
  const text = raw.replace(LEADING_TS_RE, "");
  return { ts: Date.now(), text };
}

// Line batching — accumulate console lines and flush as a batch on interval/threshold.
if (!state.pendingLines) state.pendingLines = [];
if (!state.flushTimer) state.flushTimer = null;

const FLUSH_INTERVAL_MS = 100;
const MAX_BATCH_LINES = 50;

function flushPendingLines() {
  state.flushTimer = null;
  if (!state.pendingLines.length) return;

  const lines = state.pendingLines.splice(0, state.pendingLines.length);
  state.emitter.emit("lines", lines);
}

function scheduleFlush() {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(flushPendingLines, FLUSH_INTERVAL_MS);
  state.flushTimer?.unref?.();
}

// Strip ANSI escape codes so terminal colors don't bleed into UI
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(str) {
  return str.replace(ANSI_RE, "");
}

function formatArg(arg) {
  if (typeof arg === "string") return stripAnsi(arg);
  if (arg instanceof Error) return stripAnsi(arg.stack || arg.message || String(arg));
  try {
    return stripAnsi(JSON.stringify(arg));
  } catch {
    return stripAnsi(String(arg));
  }
}

function appendLine(line, level) {
  const entry = { line, level };
  state.logs.push(entry);
  const maxLines = CONSOLE_LOG_CONFIG.maxLines;
  if (state.logs.length > maxLines) {
    state.logs = state.logs.slice(-maxLines);
  }
  state.pendingLines.push(entry);
  if (state.pendingLines.length >= MAX_BATCH_LINES) {
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    flushPendingLines();
  } else {
    scheduleFlush();
  }
}

function appendErrorLine(line) {
  state.errorLogs.push(line);
  const maxLines = CONSOLE_LOG_CONFIG.maxLines;
  if (state.errorLogs.length > maxLines) {
    state.errorLogs = state.errorLogs.slice(-maxLines);
  }
  state.errorEmitter.emit("line", line);
}

export function initConsoleLogCapture() {
  if (state.patched) return;

  for (const level of consoleLevels) {
    state.originals[level] = console[level];
    console[level] = (...args) => {
      const entry = toEntry(args);
      appendLine(entry.text, level);
      if (level === "error") appendErrorLine(entry);
      state.originals[level](...args);
    };
  }

  state.patched = true;
}

export function getConsoleLogs() {
  return state.logs;
}

export function clearConsoleLogs() {
  state.logs = [];
  state.emitter.emit("clear");
}

export function getConsoleEmitter() {
  return state.emitter;
}

export function getErrorLogs() {
  return state.errorLogs;
}

export function clearErrorLogs() {
  state.errorLogs = [];
  state.errorEmitter.emit("clear");
}

export function getErrorEmitter() {
  return state.errorEmitter;
}
