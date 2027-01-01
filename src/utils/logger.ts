import fs from "node:fs";
import path from "node:path";
import { env, PATHS } from "../config/env.js";

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const LEVEL_COLOR: Record<LogLevel, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";

class Logger {
  private readonly minPriority: number;

  constructor(level: LogLevel) {
    this.minPriority = LEVEL_PRIORITY[level] ?? LEVEL_PRIORITY.info;
    fs.mkdirSync(PATHS.logsDir, { recursive: true });
  }

  private write(level: LogLevel, scope: string, message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[level] < this.minPriority) return;

    const now = new Date();
    const iso = now.toISOString();
    const dateStamp = iso.slice(0, 10);
    const metaText =
      meta === undefined
        ? ""
        : meta instanceof Error
          ? ` | ${meta.stack || meta.message}`
          : ` | ${this.safeStringify(meta)}`;

    const plainLine = `[${iso}] [${level.toUpperCase().padEnd(5)}] [${scope}] ${message}${metaText}`;
    const colorLine = `${LEVEL_COLOR[level]}[${iso.slice(11, 19)}] [${level.toUpperCase().padEnd(5)}]${RESET} [${scope}] ${message}${metaText}`;

    if (level === "error") {
      console.error(colorLine);
    } else if (level === "warn") {
      console.warn(colorLine);
    } else {
      console.log(colorLine);
    }

    // On Windows local, append asynchronously (never block the event loop with appendFileSync!).
    // On Linux cloud containers (e.g. Pella/Wispbyte), stdout is already captured by the host panel.
    if (process.platform === "win32") {
      const logFile = path.join(PATHS.logsDir, `bot-${dateStamp}.log`);
      fs.promises.appendFile(logFile, `${plainLine}\n`, "utf8").catch(() => {});
    }
  }

  private safeStringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  debug(scope: string, message: string, meta?: unknown): void {
    this.write("debug", scope, message, meta);
  }

  info(scope: string, message: string, meta?: unknown): void {
    this.write("info", scope, message, meta);
  }

  warn(scope: string, message: string, meta?: unknown): void {
    this.write("warn", scope, message, meta);
  }

  error(scope: string, message: string, meta?: unknown): void {
    this.write("error", scope, message, meta);
  }
}

export const logger = new Logger(env.LOG_LEVEL);
