import net from 'node:net';

import { encodeMsgpack, MsgpackDecoder } from '@/modules/editor-sync/msgpack.js';

/** Lets the editor bridge distinguish a queued RPC timeout from a Neovim execution error. */
export class NvimRpcTimeoutError extends Error {}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type NvimRpcNotificationHandler = (method: string, params: unknown[]) => void;

/**
 * Lightweight Neovim Msgpack-RPC client speaking `[0, msgid, method, params]` /
 * `[1, msgid, error, result]` / `[2, method, params]` over a local Unix socket or Windows Named Pipe.
 */
export class NvimRpcClient {
  private readonly socket: net.Socket;
  private readonly decoder = new MsgpackDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly onNotification: NvimRpcNotificationHandler;
  private readonly onClose: (hadError: boolean) => void;
  private nextMsgId = 1;
  private closed = false;

  private constructor(
    socket: net.Socket,
    onNotification: NvimRpcNotificationHandler,
    onClose: (hadError: boolean) => void,
  ) {
    this.socket = socket;
    this.onNotification = onNotification;
    this.onClose = onClose;

    socket.on('data', (chunk: Buffer) => {
      let decodedFrames: unknown[];
      try {
        decodedFrames = this.decoder.push(chunk);
      } catch {
        this.close();
        return;
      }
      for (const frame of decodedFrames) {
        this.handleFrame(frame);
      }
    });

    socket.on('error', () => {
      // Handled via close event below.
    });

    socket.on('close', (hadError) => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('Neovim RPC connection closed'));
      }
      this.pending.clear();
      this.onClose(hadError);
    });
  }

  static connect(
    ipcAddress: string,
    options: {
      onNotification: NvimRpcNotificationHandler;
      onClose: (hadError: boolean) => void;
      connectTimeoutMs?: number;
    },
  ): Promise<NvimRpcClient> {
    const connectTimeoutMs = options.connectTimeoutMs ?? 1500;
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection(ipcAddress);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error('Neovim RPC connect timeout'));
      }, connectTimeoutMs);

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new NvimRpcClient(socket, options.onNotification, options.onClose));
      });

      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request(method: string, params: unknown[] = [], timeoutMs = 4000): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('Neovim RPC connection is closed'));
    }
    const msgId = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msgId);
        reject(new NvimRpcTimeoutError(`Neovim RPC timeout calling ${method}`));
      }, timeoutMs);

      this.pending.set(msgId, { resolve, reject, timer });
      try {
        this.socket.write(encodeMsgpack([0, msgId, method, params]));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(msgId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: unknown[] = []): void {
    if (this.closed) return;
    try {
      this.socket.write(encodeMsgpack([2, method, params]));
    } catch {
      // Ignore write errors on closing socket.
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Neovim RPC connection closed'));
    }
    this.pending.clear();
    this.socket.destroy();
  }

  private handleFrame(frame: unknown): void {
    if (!Array.isArray(frame) || frame.length < 3) return;
    const type = frame[0];

    // Type 1: Response [1, msgid, error, result]
    if (type === 1 && frame.length >= 4) {
      const msgId = Number(frame[1]);
      const pending = this.pending.get(msgId);
      if (!pending) return;
      this.pending.delete(msgId);
      clearTimeout(pending.timer);
      const errVal = frame[2];
      if (errVal !== null && errVal !== undefined) {
        const errMessage = Array.isArray(errVal)
          ? String(errVal[1] ?? errVal[0] ?? 'Neovim RPC error')
          : String(errVal);
        pending.reject(new Error(errMessage));
      } else {
        pending.resolve(frame[3]);
      }
      return;
    }

    // Type 2: Notification [2, method, params]
    if (type === 2) {
      const method = typeof frame[1] === 'string' ? frame[1] : '';
      const params = Array.isArray(frame[2]) ? frame[2] : [];
      if (method) {
        this.onNotification(method, params);
      }
    }
  }
}
