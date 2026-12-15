import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";

export interface CdpWebSocketOptions {
  token?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_TIMEOUT_MS = 10_000;

/** Dependency-free RFC6455 client used for CDP so bearer auth works without `ws`. */
export class CdpWebSocket {
  private socket: Socket | TLSSocket | null = null;
  private open = false;
  private connecting = false;
  private closedNotified = false;
  private buffer: Buffer = Buffer.alloc(0);
  private fragmentOpcode: number | null = null;
  private fragments: Buffer[] = [];
  private onMessageHandlers: Array<(text: string) => void> = [];
  private onCloseHandlers: Array<(error?: Error) => void> = [];

  constructor(
    private readonly url: string,
    private readonly options: CdpWebSocketOptions = {},
  ) {}

  get isOpen(): boolean {
    return this.open;
  }

  onMessage(handler: (text: string) => void): void {
    this.onMessageHandlers.push(handler);
  }

  onClose(handler: (error?: Error) => void): void {
    this.onCloseHandlers.push(handler);
  }

  async connect(): Promise<void> {
    if (this.open) return;
    if (this.connecting) throw new Error("[CdpWebSocket] Connection already in progress");
    this.connecting = true;

    const parsed = this.parseUrl();
    const net = await import("node:net");
    const key = randomBytes(16).toString("base64");
    const timeoutMs = this.options.timeoutMs && this.options.timeoutMs > 0 ? this.options.timeoutMs : DEFAULT_TIMEOUT_MS;

    try {
      const socket = await this.openSocket(parsed, net, timeoutMs);
      this.socket = socket;
      const requestHeaders = [
        `GET ${parsed.path} HTTP/1.1`,
        `Host: ${parsed.hostHeader}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${key}`,
      ];
      if (this.options.token) requestHeaders.push(`Authorization: Bearer ${this.options.token}`);
      for (const [name, value] of Object.entries(this.options.extraHeaders ?? {})) {
        requestHeaders.push(`${name}: ${value}`);
      }

      await new Promise<void>((resolve, reject) => {
        let headerText = "";
        let upgraded = false;
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`[CdpWebSocket] Upgrade timed out after ${timeoutMs} ms`));
        }, timeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          socket.off("data", onData);
          socket.off("error", onError);
          socket.off("close", onCloseBeforeUpgrade);
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onCloseBeforeUpgrade = () => {
          cleanup();
          reject(new Error("[CdpWebSocket] Socket closed before upgrade completed"));
        };
        const onData = (chunk: Buffer) => {
          if (upgraded) return;
          headerText += chunk.toString("latin1");
          const headerEnd = headerText.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          cleanup();
          const header = headerText.slice(0, headerEnd);
          const leftoverText = headerText.slice(headerEnd + 4);
          const lines = header.split("\r\n");
          const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0] ?? "");
          if (!statusMatch || statusMatch[1] !== "101") {
            const status = statusMatch?.[1] ?? "unknown";
            reject(new Error(`[CdpWebSocket] Upgrade failed: HTTP ${status}. ${header.slice(0, 300)}`));
            socket.destroy();
            return;
          }
          const acceptHeader = lines
            .slice(1)
            .find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
          const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64");
          const actualAccept = acceptHeader?.slice(acceptHeader.indexOf(":") + 1).trim();
          if (actualAccept !== expectedAccept) {
            reject(new Error("[CdpWebSocket] Invalid Sec-WebSocket-Accept response"));
            socket.destroy();
            return;
          }
          upgraded = true;
          this.open = true;
          this.attachSocket(socket);
          const leftover = Buffer.from(leftoverText, "latin1");
          if (leftover.length > 0) this.buffer = leftover;
          if (this.buffer.length > 0) this.processFrames();
          resolve();
        };

        socket.on("data", onData);
        socket.on("error", onError);
        socket.on("close", onCloseBeforeUpgrade);
        socket.write(requestHeaders.join("\r\n") + "\r\n\r\n");
      });
    } catch (error) {
      this.socket?.destroy();
      this.socket = null;
      this.open = false;
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  sendText(text: string): void {
    if (!this.open || !this.socket) throw new Error("[CdpWebSocket] sendText called while socket is not open");
    this.sendFrame(0x1, Buffer.from(text, "utf8"));
  }

  close(): void {
    if (this.socket && this.open) {
      try {
        this.sendFrame(0x8, Buffer.from([0x03, 0xe8]));
      } catch {
        // The socket may already be gone.
      }
    }
    this.socket?.destroy();
    this.socket = null;
    this.finishClose(undefined);
  }

  private parseUrl(): { host: string; port: number; hostHeader: string; path: string; secure: boolean } {
    const parsed = new URL(this.url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new Error(`[CdpWebSocket] Unsupported URL protocol: ${parsed.protocol}`);
    }
    const secure = parsed.protocol === "wss:";
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : secure ? 443 : 80;
    return {
      host,
      port,
      hostHeader: parsed.host,
      path: `${parsed.pathname || "/"}${parsed.search}`,
      secure,
    };
  }

  private async openSocket(
    parsed: { host: string; port: number; secure: boolean },
    net: typeof import("node:net"),
    timeoutMs: number,
  ): Promise<Socket | TLSSocket> {
    if (!parsed.secure) {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = net.createConnection({ host: parsed.host, port: parsed.port });
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`[CdpWebSocket] Connection timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        socket.once("connect", () => {
          clearTimeout(timer);
          resolve(socket);
        });
        socket.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    }
    const tls = await import("node:tls");
    return await new Promise<TLSSocket>((resolve, reject) => {
      const socket = tls.connect({ host: parsed.host, port: parsed.port, servername: parsed.host });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`[CdpWebSocket] TLS connection timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private attachSocket(socket: Socket | TLSSocket): void {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
      this.processFrames();
    });
    socket.on("error", (error: Error) => {
      this.finishClose(error);
      socket.destroy();
    });
    socket.on("close", () => {
      this.finishClose(undefined);
      if (this.socket === socket) this.socket = null;
    });
  }

  private processFrames(): void {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < offset + 2) return;
        length = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLength = this.buffer.readBigUInt64BE(offset);
        if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.finishClose(new Error("[CdpWebSocket] Frame too large"));
          this.socket?.destroy();
          return;
        }
        length = Number(bigLength);
        offset += 8;
      }
      let maskKey: Buffer | null = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (maskKey) {
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] ^= maskKey[index % 4];
        }
      }
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode >= 0x8 && !fin) {
      this.failProtocol("Fragmented control frame");
      return;
    }
    switch (opcode) {
      case 0x0: {
        if (this.fragmentOpcode === null) {
          this.failProtocol("Unexpected continuation frame");
          return;
        }
        this.fragments.push(payload);
        if (!fin) return;
        const complete = Buffer.concat(this.fragments);
        const messageOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.deliverMessage(messageOpcode, complete);
        return;
      }
      case 0x1:
      case 0x2: {
        if (this.fragmentOpcode !== null) {
          this.failProtocol("Data frame during fragmented message");
          return;
        }
        if (!fin) {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
          return;
        }
        this.deliverMessage(opcode, payload);
        return;
      }
      case 0x8:
        if (!this.socket || this.closedNotified) return;
        try {
          this.sendFrame(0x8, payload.length > 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
        } catch {
          // Ignore close failures.
        }
        this.socket.destroy();
        this.finishClose(undefined);
        return;
      case 0x9: {
        const socket = this.socket;
        if (!socket || this.closedNotified) return;
        try {
          this.sendFrame(0xa, payload);
        } catch (error) {
          this.finishClose(error instanceof Error ? error : new Error(String(error)));
          socket.destroy();
        }
        return;
      }
      case 0xa:
        return;
      default:
        this.failProtocol(`Unsupported opcode ${opcode}`);
    }
  }

  private deliverMessage(opcode: number, payload: Buffer): void {
    const text = opcode === 0x1 ? payload.toString("utf8") : payload.toString("base64");
    for (const handler of this.onMessageHandlers) {
      try {
        handler(text);
      } catch {
        // Tool handlers own their errors.
      }
    }
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (!this.socket) throw new Error("[CdpWebSocket] Socket is not connected");
    const mask = randomBytes(4);
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | length;
      mask.copy(header, 2);
    } else if (length < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
      masked[index] = payload[index] ^ mask[index % 4];
    }
    this.socket.write(Buffer.concat([header, masked]));
  }

  private failProtocol(message: string): void {
    this.finishClose(new Error(`[CdpWebSocket] ${message}`));
    this.socket?.destroy();
    this.socket = null;
  }

  private finishClose(error?: Error): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.open = false;
    const handlers = this.onCloseHandlers.splice(0);
    for (const handler of handlers) {
      try {
        handler(error);
      } catch {
        // Ignore handler failures.
      }
    }
  }
}

