// A remote MCP server, reached over streamable HTTP. The host starts
// `nodrail connection run` on stdio as it does for any connection, and
// Nodrail carries each message to the declared URL and back: the host's
// config holds no URL and no header, a secret header is read only now, and
// the hook judges every call by the connection's name, as for a local one.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ConnectionSpec } from "@nodrail/sdk/yaml";
import type { Env } from "../config.ts";
import { secretValue } from "@nodrail/sdk/command-line";

type Message = { jsonrpc?: string; id?: unknown; method?: string } & Record<
  string,
  unknown
>;

/** The headers sent to the server: its own plain values and secrets read now. */
export function remoteHeaders(spec: ConnectionSpec, env: Env) {
  const headers: Record<string, string> = Object.fromEntries(
    Object.entries(spec.headers).map(([name, value]) => [
      name,
      typeof value === "string" ? value : secretValue(value, env),
    ]),
  );
  if (spec.bearer)
    headers.authorization = `Bearer ${secretValue(spec.bearer, env)}`;
  return headers;
}

/** Each message of a `text/event-stream` body, as its `data` lines say it. */
async function* events(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line === "") {
        if (data.length > 0) yield data.join("\n");
        data = [];
      } else if (line.startsWith("data:"))
        data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length > 0) yield data.join("\n");
}

/** A JSON-RPC error answer to a request the server didn't answer. */
const failed = (id: unknown, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32000, message },
});

/** One MCP session with a remote server, by the declared URL alone. */
export class RemoteSession {
  private session: string | null = null;
  private protocol: string | null = null;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /**
   * Sends one message and hands on each message the server answers with,
   * from a JSON body or an event stream. A redirect is refused: the URL
   * reviewed is the only one these headers ever go to.
   */
  async send(message: Message, answer: (reply: Message) => void) {
    const isRequest = message.id !== undefined && message.method !== undefined;
    let response: Response;
    try {
      response = await this.fetcher(this.url, {
        method: "POST",
        redirect: "error",
        headers: {
          ...this.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.session ? { "mcp-session-id": this.session } : {}),
          ...(this.protocol ? { "mcp-protocol-version": this.protocol } : {}),
        },
        body: JSON.stringify(message),
      });
    } catch (error) {
      if (isRequest)
        answer(
          failed(
            message.id,
            `the remote server can't be reached: ${(error as Error).message}`,
          ),
        );
      return;
    }
    this.session = response.headers.get("mcp-session-id") ?? this.session;
    if (!response.ok) {
      await response.body?.cancel();
      if (isRequest)
        answer(
          failed(
            message.id,
            `the remote server answered HTTP ${response.status}`,
          ),
        );
      return;
    }
    const type = response.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream") && response.body) {
      for await (const data of events(response.body)) this.hand(data, answer);
      return;
    }
    const text = await response.text();
    if (text.trim() !== "") this.hand(text, answer);
  }

  /** One body: a message, or a batch of them; the protocol version kept. */
  private hand(text: string, answer: (reply: Message) => void) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    for (const reply of Array.isArray(parsed) ? parsed : [parsed]) {
      const version = (reply as { result?: { protocolVersion?: unknown } })
        ?.result?.protocolVersion;
      if (typeof version === "string") this.protocol = version;
      answer(reply as Message);
    }
  }

  /** Ends the session on the server, if it gave one; never throws. */
  async close() {
    if (!this.session) return;
    try {
      const response = await this.fetcher(this.url, {
        method: "DELETE",
        redirect: "error",
        headers: {
          ...this.headers,
          "mcp-session-id": this.session,
          ...(this.protocol ? { "mcp-protocol-version": this.protocol } : {}),
        },
      });
      await response.body?.cancel();
    } catch {
      // The server ends it on its own.
    }
  }
}

/**
 * Carries the host's stdio to the remote server until the host closes it.
 * Initialize goes first, alone; the rest go as they come, answered in the
 * order the server answers.
 */
export async function bridgeRemote(input: {
  url: string;
  headers: Record<string, string>;
  stdin: Readable;
  stdout: Writable;
  fetcher?: typeof fetch;
}) {
  const remote = new RemoteSession(input.url, input.headers, input.fetcher);
  const write = (reply: Message) =>
    input.stdout.write(`${JSON.stringify(reply)}\n`);
  let ready: Promise<void> = Promise.resolve();
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input: input.stdin })) {
    if (line.trim() === "") continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      continue;
    }
    const sent =
      message.method === "initialize"
        ? (ready = ready.then(() => remote.send(message, write)))
        : ready.then(() => remote.send(message, write));
    pending.add(sent);
    void sent.finally(() => pending.delete(sent));
  }
  await Promise.allSettled(pending);
  await remote.close();
}

/**
 * The remote server's tools, as apply checks them: initialize, then
 * tools/list, within the time given. It calls none.
 */
export async function remoteTools<T>(
  url: string,
  headers: Record<string, string>,
  timeout: number,
  fetcher: typeof fetch = fetch,
): Promise<T[]> {
  const signal = AbortSignal.timeout(timeout);
  const bounded: typeof fetch = (target, init) =>
    fetcher(target, { ...init, signal });
  const remote = new RemoteSession(url, headers, bounded);
  const replies: Message[] = [];
  const answer = (reply: Message) => replies.push(reply);
  const asked = async (message: Message) => {
    replies.length = 0;
    await remote.send(message, answer);
    const reply = replies.find((each) => each.id === message.id);
    const error = (reply as { error?: { message?: string } } | undefined)
      ?.error;
    if (!reply || error)
      throw new Error(error?.message ?? "the remote server didn't answer");
    return reply as Message & { result?: Record<string, unknown> };
  };
  try {
    await asked({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nodrail-plan", version: "0" },
      },
    });
    await remote.send(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      answer,
    );
    const listed = await asked({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    return (listed.result?.tools as T[] | undefined) ?? [];
  } finally {
    await remote.close();
  }
}
