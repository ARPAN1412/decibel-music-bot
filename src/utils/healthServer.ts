import http from "node:http";
import { isNodeVoiceReady } from "../music/LavalinkManager.js";
import { logger } from "./logger.js";
import type { DecibelClient } from "../types/bot.js";

/**
 * Lightweight HTTP Health Server for cloud Web Service platforms (Render, Koyeb, Fly.io, etc.).
 * - Binds immediately to 0.0.0.0:$PORT when PORT (or HEALTH_PORT) is provided.
 * - Answers GET/HEAD `/` and `/health` in <1ms with non-sensitive health JSON (zero secrets).
 * - Does nothing locally on Windows when neither PORT nor HEALTH_PORT is set.
 */
export class HealthHttpServer {
  private server: http.Server | null = null;
  private boundPort = 0;

  get port(): number {
    return this.boundPort;
  }

  async start(clientRef: () => DecibelClient | null, overridePort?: number): Promise<number> {
    const rawPort = overridePort ?? Number(process.env.PORT || process.env.HEALTH_PORT || 0);
    if (!Number.isFinite(rawPort) || (overridePort === undefined && rawPort <= 0)) {
      return 0;
    }

    if (this.server) return this.boundPort;

    this.server = http.createServer((req, res) => {
      const method = req.method || "GET";
      const pathname = (req.url || "/").split("?")[0];

      if ((method === "GET" || method === "HEAD") && (pathname === "/" || pathname === "/health" || pathname === "/healthz")) {
        const client = clientRef();
        const nodes = client?.lavalink
          ? [...client.lavalink.nodeManager.nodes.values()].map((n) => ({
              id: n.id,
              ready: isNodeVoiceReady(n),
              playing: n.stats?.playingPlayers ?? 0,
            }))
          : [];

        const payload = JSON.stringify({
          status: "ok",
          service: "decibel-music-bot",
          bot: client?.user?.tag ?? "starting",
          discordReady: Boolean(client?.isReady()),
          pingMs: client?.ws?.ping ?? -1,
          activePlayers: client?.lavalink?.players?.size ?? 0,
          lavalinkNodes: nodes,
          uptimeSec: Math.floor(process.uptime()),
        });

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(method === "HEAD" ? undefined : payload);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(method === "HEAD" ? undefined : JSON.stringify({ status: "not_found" }));
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(rawPort, "0.0.0.0", () => {
        const addr = this.server!.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : rawPort;
        resolve();
      });
    });

    logger.info("HealthServer", `HTTP health endpoint listening on http://0.0.0.0:${this.boundPort}/health`);
    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
    this.boundPort = 0;
  }
}
