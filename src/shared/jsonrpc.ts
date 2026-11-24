/**
 * Shared JSON-RPC / newline-framing helpers.
 *
 * Used by the contract capture harness (client side) and by the Phase 0 proxy
 * (shadow parser). These helpers never modify relayed bytes; they only parse
 * copies.
 */
import type { Readable, Writable } from "node:stream";

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

/** Splits a byte stream into newline-delimited lines, retaining partial data. */
export class LineBuffer {
  #pending: Buffer = Buffer.alloc(0);

  /** @returns complete lines without terminator */
  feed(chunk: Buffer | string): string[] {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, data]) : data;
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < this.#pending.length; i++) {
      if (this.#pending[i] === 0x0a) {
        let end = i;
        if (end > start && this.#pending[end - 1] === 0x0d) end--;
        if (end > start) lines.push(this.#pending.subarray(start, end).toString("utf8"));
        start = i + 1;
      }
    }
    if (start > 0) this.#pending = this.#pending.subarray(start);
    return lines;
  }

  get pendingBytes(): number {
    return this.#pending.length;
  }
}

/** Safely parse a JSON-RPC line. Returns null for non-JSON or empty lines. */
export function parseLine(line: string): JsonRpcMessage | null {
  if (!line || !line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as JsonRpcMessage) : null;
  } catch {
    return null;
  }
}

/** Write one newline-framed JSON message. */
export function writeJson(stream: Pick<Writable, "write">, value: unknown): boolean {
  return stream.write(JSON.stringify(value) + "\n");
}

interface Waiter {
  resolve: (msg: JsonRpcMessage) => void;
  reject: (err: Error) => void;
}

/**
 * Minimal client for a newline-JSON-RPC server over child stdio.
 * Requests are serial, which keeps captured fixtures deterministic.
 */
export class RpcPeer {
  #stdin: Writable;
  #buffer = new LineBuffer();
  #waiters = new Map<string, Waiter>();
  #nextId = 1;
  #closed = false;
  #onNotification?: (msg: JsonRpcMessage) => void;

  constructor(stdin: Writable, stdout: Readable, options: { onNotification?: (msg: JsonRpcMessage) => void } = {}) {
    this.#stdin = stdin;
    this.#onNotification = options.onNotification;
    stdout.on("data", (chunk: Buffer) => this.#onData(chunk));
  }

  #onData(chunk: Buffer): void {
    for (const line of this.#buffer.feed(chunk)) {
      const msg = parseLine(line);
      if (!msg) continue;
      const key = msg.id === undefined || msg.id === null ? null : String(msg.id);
      if (key !== null && this.#waiters.has(key)) {
        const waiter = this.#waiters.get(key)!;
        this.#waiters.delete(key);
        waiter.resolve(msg);
      } else if (msg.method && this.#onNotification) {
        this.#onNotification(msg);
      }
    }
  }

  request(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<JsonRpcMessage> {
    if (this.#closed) return Promise.reject(new Error("RpcPeer is closed"));
    const id = this.#nextId++;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(String(id));
        reject(new Error(`timeout waiting for ${method} (id ${id})`));
      }, timeoutMs);
      this.#waiters.set(String(id), {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        reject,
      });
      writeJson(this.#stdin, { jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown = {}): void {
    writeJson(this.#stdin, { jsonrpc: "2.0", method, params });
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.values()) waiter.reject(new Error("RpcPeer closed"));
    this.#waiters.clear();
  }
}

/** Replace machine-specific absolute paths in captured fixtures. */
export function scrub<T>(value: T, replacements: ReadonlyArray<readonly [string, string]> = []): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const [from, to] of replacements) {
      if (from) out = out.split(from).join(to);
    }
    return out as unknown as T;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, replacements)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrub(item, replacements);
    }
    return out as unknown as T;
  }
  return value;
}
