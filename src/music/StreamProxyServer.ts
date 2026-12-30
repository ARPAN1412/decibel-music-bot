import http from "node:http";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { env, PATHS } from "../config/env.js";
import { logger } from "../utils/logger.js";

export interface ProxyStreamEntry {
  token: string;
  /** Direct media URL extracted by yt-dlp (optional if piping via yt-dlp) */
  mediaUrl?: string;
  /** Original webpage URL for piping via yt-dlp */
  originalUrl: string;
  /** Always pipe yt-dlp -> ffmpeg to avoid CDN 403/session-bound URL rejections */
  preferYtDlpPipe?: boolean;
  httpHeaders?: Record<string, string>;
  title: string;
  author: string;
  durationMs: number;
  artworkUrl: string | null;
  sourceName: string;
  isLive: boolean;
  createdAt: number;
  expiresAt: number;
}

/**
 * Local loopback (127.0.0.1) FFmpeg / yt-dlp audio stream proxy.
 * Lets Lavalink play ANY link from 1,700+ sites (TikTok, Instagram, X, Reddit, Bilibili,
 * Mixcloud, YouTube failover, etc.) with full DSP filters, pause/resume, volume, and DAVE E2EE!
 */
export class StreamProxyServer {
  private server: http.Server | null = null;
  private boundPort: number = env.STREAM_PROXY_PORT;
  private readonly entries = new Map<string, ProxyStreamEntry>();
  private readonly activeChildren = new Set<ChildProcess>();
  private gcTimer: NodeJS.Timeout | null = null;

  get baseUrl(): string {
    return `http://${env.STREAM_PROXY_HOST}:${this.boundPort}`;
  }

  async start(portOverride?: number): Promise<void> {
    if (this.server) return;

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        logger.error("StreamProxy", "Unhandled request error", err);
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("Internal Stream Proxy Error");
        }
      });
    });

    const targetPort = portOverride ?? env.STREAM_PROXY_PORT;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(targetPort, env.STREAM_PROXY_HOST, () => {
        this.server!.off("error", reject);
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        logger.info("StreamProxy", `Loopback audio proxy listening on ${this.baseUrl}`);
        resolve();
      });
    });

    // Periodically clean up expired tokens (TTL 4 hours so queued tracks stay playable)
    this.gcTimer = setInterval(() => {
      const now = Date.now();
      for (const [token, entry] of this.entries) {
        if (entry.expiresAt <= now) {
          this.entries.delete(token);
        }
      }
    }, 5 * 60 * 1000);
    this.gcTimer.unref();
  }

  register(data: Omit<ProxyStreamEntry, "token" | "createdAt" | "expiresAt">, ttlMs = 4 * 60 * 60 * 1000): string {
    const token = crypto.randomBytes(18).toString("hex");
    const now = Date.now();
    this.entries.set(token, {
      ...data,
      token,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    return `${this.baseUrl}/stream/${token}.mp3`;
  }

  getEntry(token: string): ProxyStreamEntry | undefined {
    const entry = this.entries.get(token);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(token);
      return undefined;
    }
    return entry;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!req.url) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          registeredStreams: this.entries.size,
          activeTranscodes: this.activeChildren.size,
        })
      );
      return;
    }

    const match = req.url.match(/^\/stream\/([a-f0-9]+)(?:\.mp3)?(?:\?.*)?$/i);
    if (!match) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const entry = this.getEntry(match[1]);
    if (!entry) {
      res.writeHead(410);
      res.end("Stream token expired");
      return;
    }

    // Handle HEAD probes from Lavalink cleanly without launching transcode
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
        "Accept-Ranges": "none",
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
      "Transfer-Encoding": "chunked",
    });

    const childEnv = {
      ...process.env,
      TEMP: PATHS.tmpDir,
      TMP: PATHS.tmpDir,
      XDG_CACHE_HOME: PATHS.cacheDir,
    };

    let ytdlpProc: ChildProcess | null = null;
    let ffmpegProc: ChildProcess;

    const useDirectMediaUrl = Boolean(entry.mediaUrl && !entry.preferYtDlpPipe);

    if (useDirectMediaUrl && entry.mediaUrl) {
      const ffmpegArgs: string[] = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "5",
      ];

      if (entry.httpHeaders && Object.keys(entry.httpHeaders).length > 0) {
        const headerBlock = Object.entries(entry.httpHeaders)
          .filter(([k, v]) => k && v && k.toLowerCase() !== "host")
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n");
        if (headerBlock) {
          ffmpegArgs.push("-headers", `${headerBlock}\r\n`);
        }
      }

      ffmpegArgs.push(
        "-i",
        entry.mediaUrl,
        "-vn",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "192k",
        "-f",
        "mp3",
        "pipe:1"
      );

      ffmpegProc = spawn(PATHS.ffmpegExe, ffmpegArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
      });
    } else {
      // Pipe yt-dlp directly into ffmpeg — bypasses CDN 403s, TLS/header checks, and HLS/DASH muxing!
      ytdlpProc = spawn(
        PATHS.ytdlpExe,
        [
          "--quiet",
          "--no-warnings",
          "--no-playlist",
          "--cache-dir",
          PATHS.cacheYtdlp,
          "--js-runtimes",
          "node",
          "-f",
          "bestaudio/best",
          "-o",
          "-",
          entry.originalUrl,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: childEnv,
        }
      );

      ffmpegProc = spawn(
        PATHS.ffmpegExe,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          "pipe:0",
          "-vn",
          "-ar",
          "48000",
          "-ac",
          "2",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "192k",
          "-f",
          "mp3",
          "pipe:1",
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: childEnv,
        }
      );

      // Prevent unhandled EPIPE errors when Lavalink closes a probe or skips a track!
      ffmpegProc.stdin?.on("error", () => {});
      ytdlpProc.stdout?.on("error", () => {});
      ytdlpProc.on("error", (err) => logger.error("StreamProxy", "yt-dlp spawn error", err));
      ytdlpProc.stdout?.pipe(ffmpegProc.stdin!);
      this.activeChildren.add(ytdlpProc);
    }

    this.activeChildren.add(ffmpegProc);

    const cleanup = () => {
      try {
        ytdlpProc?.stdout?.unpipe();
        ffmpegProc.stdout?.unpipe();
      } catch {
        // ignore
      }
      if (ffmpegProc && !ffmpegProc.killed) {
        ffmpegProc.kill("SIGTERM");
      }
      if (ytdlpProc && !ytdlpProc.killed) {
        ytdlpProc.kill("SIGTERM");
      }
      this.activeChildren.delete(ffmpegProc);
      if (ytdlpProc) this.activeChildren.delete(ytdlpProc);
    };

    ffmpegProc.stdout?.on("error", () => {});
    res.on("error", () => cleanup());

    ffmpegProc.stderr?.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) logger.debug("StreamProxy:ffmpeg", msg);
    });

    ytdlpProc?.stderr?.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) logger.debug("StreamProxy:yt-dlp", msg);
    });

    ffmpegProc.stdout?.pipe(res);

    res.on("close", cleanup);
    req.on("close", cleanup);
    ffmpegProc.on("exit", () => {
      this.activeChildren.delete(ffmpegProc);
      if (!res.writableEnded) res.end();
    });
    ytdlpProc?.on("exit", () => {
      this.activeChildren.delete(ytdlpProc!);
    });
    ffmpegProc.on("error", (err) => {
      logger.error("StreamProxy", "FFmpeg spawn error", err);
      cleanup();
      if (!res.writableEnded) res.end();
    });
  }

  async stop(): Promise<void> {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    for (const child of this.activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.activeChildren.clear();
    this.entries.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}
