import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { handleTelegramHttpRequest } from "./http/index.js";
import { startTelegramWebhook } from "./webhook.js";

const handlerSpy = vi.hoisted(() =>
  vi.fn(
    (_req: unknown, res: { writeHead: (status: number) => void; end: (body?: string) => void }) => {
      res.writeHead(200);
      res.end("ok");
    },
  ),
);
const setWebhookSpy = vi.hoisted(() => vi.fn());
const stopSpy = vi.hoisted(() => vi.fn());
const webhookCallbackSpy = vi.hoisted(() => vi.fn(() => handlerSpy));
const createTelegramBotSpy = vi.hoisted(() =>
  vi.fn(() => ({
    api: { setWebhook: setWebhookSpy },
    stop: stopSpy,
  })),
);

vi.mock("grammy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("grammy")>();
  return {
    ...actual,
    webhookCallback: webhookCallbackSpy,
  };
});

vi.mock("./bot.js", () => ({
  createTelegramBot: createTelegramBotSpy,
}));

describe("startTelegramWebhook", () => {
  it("starts legacy server when webhookHost/webhookPort is set", async () => {
    createTelegramBotSpy.mockClear();
    webhookCallbackSpy.mockClear();
    setWebhookSpy.mockClear();
    handlerSpy.mockClear();
    const cfg = { bindings: [] };
    const { server, stop } = await startTelegramWebhook({
      token: "tok",
      secret: "secret",
      accountId: "opie",
      config: cfg,
      port: 0, // random free port
      host: "127.0.0.1",
      path: "/hook",
      publicUrl: "https://example.test/hook",
    });
    expect(createTelegramBotSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "opie",
        config: expect.objectContaining({ bindings: [] }),
      }),
    );
    expect(server).toBeDefined();
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("no address");
    }
    const url = `http://127.0.0.1:${address.port}`;

    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
    await fetch(`${url}/hook`, { method: "POST" });
    expect(handlerSpy).toHaveBeenCalled();
    expect(setWebhookSpy).toHaveBeenCalledWith(
      "https://example.test/hook",
      expect.objectContaining({
        secret_token: "secret",
      }),
    );
    expect(webhookCallbackSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        api: expect.objectContaining({
          setWebhook: expect.any(Function),
        }),
      }),
      "http",
      {
        secretToken: "secret",
        onTimeout: "return",
        timeoutMilliseconds: 10_000,
      },
    );
    stop();
  });

  it("registers webhook with gateway HTTP ingress by default", async () => {
    handlerSpy.mockClear();
    setWebhookSpy.mockClear();
    createTelegramBotSpy.mockClear();
    webhookCallbackSpy.mockClear();
    const abort = new AbortController();
    const cfg = { bindings: [] };
    const gatewayServer = createServer((req, res) => {
      void (async () => {
        if (await handleTelegramHttpRequest(req, res)) {
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    await new Promise<void>((resolve) => gatewayServer.listen(0, "127.0.0.1", () => resolve()));
    const address = gatewayServer.address();
    if (!address || typeof address === "string") {
      throw new Error("gateway address missing");
    }

    const settled = vi.fn();
    const started = startTelegramWebhook({
      token: "tok",
      secret: "secret",
      accountId: "opie",
      config: cfg,
      abortSignal: abort.signal,
      path: "/hook",
      publicUrl: "https://example.test/hook",
    }).then(settled);

    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    await fetch(`http://127.0.0.1:${address.port}/hook`, { method: "POST" });
    expect(handlerSpy).toHaveBeenCalled();
    abort.abort();
    await started;
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    expect(setWebhookSpy).toHaveBeenCalledWith(
      "https://example.test/hook",
      expect.objectContaining({
        secret_token: "secret",
      }),
    );
  });

  it("rejects startup when webhook secret is missing", async () => {
    await expect(
      startTelegramWebhook({
        token: "tok",
      }),
    ).rejects.toThrow(/requires a non-empty secret token/i);
  });

  it("requires webhookUrl when using gateway ingress", async () => {
    await expect(
      startTelegramWebhook({
        token: "tok",
        secret: "secret",
      }),
    ).rejects.toThrow(/requires channels\.telegram\.webhookUrl/i);
  });
});
