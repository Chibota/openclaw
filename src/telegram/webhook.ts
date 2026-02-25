import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { webhookCallback } from "grammy";
import type { OpenClawConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { installRequestBodyLimitGuard } from "../infra/http-body.js";
import type { RuntimeEnv } from "../runtime.js";
import { resolveTelegramAllowedUpdates } from "./allowed-updates.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { createTelegramBot } from "./bot.js";
import { registerTelegramHttpHandler } from "./http/index.js";

const TELEGRAM_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
const TELEGRAM_WEBHOOK_BODY_TIMEOUT_MS = 30_000;
const TELEGRAM_WEBHOOK_CALLBACK_TIMEOUT_MS = 10_000;
const TELEGRAM_LEGACY_WEBHOOK_PORT = 8787;
const TELEGRAM_LEGACY_WEBHOOK_HOST = "127.0.0.1";

const waitForAbort = async (abortSignal?: AbortSignal): Promise<void> => {
  if (!abortSignal || abortSignal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    abortSignal.addEventListener("abort", () => resolve(), { once: true });
  });
};

const shouldUseLegacyWebhookServer = (opts: { host?: string; port?: number }): boolean => {
  const normalizedHost = typeof opts.host === "string" ? opts.host.trim() : "";
  return Boolean(normalizedHost) || typeof opts.port === "number";
};

export async function startTelegramWebhook(opts: {
  token: string;
  accountId?: string;
  config?: OpenClawConfig;
  path?: string;
  port?: number;
  host?: string;
  secret?: string;
  runtime?: RuntimeEnv;
  fetch?: typeof fetch;
  abortSignal?: AbortSignal;
  healthPath?: string;
  publicUrl?: string;
}) {
  const path = opts.path ?? "/telegram-webhook";
  const healthPath = opts.healthPath ?? "/healthz";
  const secret = typeof opts.secret === "string" ? opts.secret.trim() : "";
  if (!secret) {
    throw new Error(
      "Telegram webhook mode requires a non-empty secret token. " +
        "Set channels.telegram.webhookSecret in your config.",
    );
  }
  const runtime = opts.runtime;

  const bot = createTelegramBot({
    token: opts.token,
    runtime,
    proxyFetch: opts.fetch,
    config: opts.config,
    accountId: opts.accountId,
  });

  const handler = webhookCallback(bot, "http", {
    secretToken: secret,
    onTimeout: "return",
    timeoutMilliseconds: TELEGRAM_WEBHOOK_CALLBACK_TIMEOUT_MS,
  });

  const webhookHandler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    const guard = installRequestBodyLimitGuard(req, res, {
      maxBytes: TELEGRAM_WEBHOOK_MAX_BODY_BYTES,
      timeoutMs: TELEGRAM_WEBHOOK_BODY_TIMEOUT_MS,
      responseFormat: "text",
    });
    if (guard.isTripped()) {
      return;
    }
    const handled = handler(req, res);
    if (handled && typeof handled.catch === "function") {
      void handled
        .catch((err: unknown) => {
          if (guard.isTripped()) {
            return;
          }
          runtime?.error?.(`telegram webhook handler failed: ${formatErrorMessage(err)}`);
          if (!res.headersSent) {
            res.writeHead(500);
          }
          res.end();
        })
        .finally(() => guard.dispose());
    } else {
      guard.dispose();
    }
  };

  if (shouldUseLegacyWebhookServer(opts)) {
    const host = opts.host?.trim() || TELEGRAM_LEGACY_WEBHOOK_HOST;
    const port = opts.port ?? TELEGRAM_LEGACY_WEBHOOK_PORT;
    const publicUrl =
      opts.publicUrl ?? `http://${host === "0.0.0.0" ? "localhost" : host}:${port}${path}`;

    const server: HttpServer = createHttpServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (pathname === healthPath) {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (pathname !== path) {
        res.writeHead(404);
        res.end();
        return;
      }
      webhookHandler(req, res);
    });

    let stopped = false;
    const stop = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      server.close();
      void bot.stop();
    };

    try {
      await withTelegramApiErrorLogging({
        operation: "setWebhook",
        runtime,
        fn: () =>
          bot.api.setWebhook(publicUrl, {
            secret_token: secret,
            allowed_updates: resolveTelegramAllowedUpdates(),
          }),
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });

      runtime?.log?.(`telegram webhook listening on ${publicUrl}`);
      if (opts.abortSignal) {
        opts.abortSignal.addEventListener("abort", stop, { once: true });
        await waitForAbort(opts.abortSignal);
      }
      return { bot, server, stop };
    } catch (err) {
      stop();
      throw err;
    }
  }

  const publicUrl = opts.publicUrl?.trim();
  if (!publicUrl) {
    throw new Error(
      "Telegram webhook mode requires channels.telegram.webhookUrl " +
        "when using gateway HTTP ingress.",
    );
  }

  const unregister = registerTelegramHttpHandler({
    path,
    handler: webhookHandler,
    log: runtime?.log,
    accountId: opts.accountId,
  });

  try {
    await withTelegramApiErrorLogging({
      operation: "setWebhook",
      runtime,
      fn: () =>
        bot.api.setWebhook(publicUrl, {
          secret_token: secret,
          allowed_updates: resolveTelegramAllowedUpdates(),
        }),
    });

    runtime?.log?.(`telegram webhook registered at ${path}`);

    await waitForAbort(opts.abortSignal);
  } finally {
    unregister();
  }

  await bot.stop();
  return { bot, stop: unregister };
}
