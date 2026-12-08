import http from 'node:http';
import https from 'node:https';

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_HTTP_MAX_BYTES = 10 * 1024 * 1024;

export type HttpClientErrorCode =
  | 'HTTP_INVALID_URL'
  | 'HTTP_TIMEOUT'
  | 'HTTP_ABORTED'
  | 'HTTP_RESPONSE_TOO_LARGE'
  | 'HTTP_NETWORK_ERROR'
  | 'HTTP_STATUS_ERROR'
  | 'HTTP_INVALID_JSON';

export class HttpClientError extends Error {
  readonly code: HttpClientErrorCode;
  readonly statusCode?: number;
  readonly responseBody?: string;

  constructor(
    message: string,
    options: {
      code: HttpClientErrorCode;
      statusCode?: number;
      responseBody?: string;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HttpClientError';
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.responseBody = options.responseBody;
  }
}

export type HttpRequestOptions = {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Uint8Array | Buffer | Record<string, unknown> | null;
  timeoutMs?: number;
  maxBytes?: number;
  insecureTls?: boolean;
  signal?: AbortSignal;
  throwOnHttpError?: boolean;
};

export type HttpBytesResponse = {
  ok: boolean;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

export type HttpJsonResponse<T = unknown> = {
  ok: boolean;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  data: T;
  rawText: string;
};

function parseRequestUrl(url: string | URL): URL {
  try {
    const parsed = url instanceof URL ? url : new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HttpClientError(`Unsupported URL protocol: ${parsed.protocol}`, {
        code: 'HTTP_INVALID_URL',
      });
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpClientError) {
      throw error;
    }
    throw new HttpClientError(`Invalid URL: ${String(url)}`, {
      code: 'HTTP_INVALID_URL',
      cause: error,
    });
  }
}

function serializeBody(
  body: HttpRequestOptions['body'],
  headers: http.OutgoingHttpHeaders,
): Buffer | null {
  if (body === undefined || body === null) {
    return null;
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
  if (!hasContentType) {
    headers['Content-Type'] = 'application/json';
  }
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/**
 * Performs an HTTP/HTTPS request and returns the response payload as a `Buffer`.
 *
 * Safeguards:
 * - Enforces `timeoutMs` (default 10s) and destroys the underlying request on timeout.
 * - Enforces `maxBytes` (default 10 MiB) on every incoming chunk, immediately destroying
 *   the response stream on overflow so unbounded payloads cannot exhaust memory.
 * - Handles `res.on('error')`, `req.on('error')`, and optional `AbortSignal` cleanly.
 */
export function requestBytes(
  url: string | URL,
  options: HttpRequestOptions = {},
): Promise<HttpBytesResponse> {
  const parsedUrl = parseRequestUrl(url);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_HTTP_TIMEOUT_MS;
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_HTTP_MAX_BYTES;
  const method = (options.method ?? 'GET').toUpperCase();
  const headers: http.OutgoingHttpHeaders = { ...(options.headers ?? {}) };
  const payload = serializeBody(options.body, headers);
  if (payload !== null) {
    const hasContentLength = Object.keys(headers).some((key) => key.toLowerCase() === 'content-length');
    if (!hasContentLength) {
      headers['Content-Length'] = payload.byteLength;
    }
  }

  return new Promise<HttpBytesResponse>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        new HttpClientError('HTTP request aborted before send', {
          code: 'HTTP_ABORTED',
          cause: options.signal.reason,
        }),
      );
      return;
    }

    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanup = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (error: HttpClientError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (response: HttpBytesResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };

    const onAbort = () => {
      fail(
        new HttpClientError('HTTP request aborted', {
          code: 'HTTP_ABORTED',
          cause: options.signal?.reason,
        }),
      );
      activeRes?.destroy();
      req?.destroy();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const requestFn = parsedUrl.protocol === 'https:' ? https.request : http.request;
    const requestOptions: https.RequestOptions = {
      method,
      headers,
      timeout: timeoutMs,
      ...(parsedUrl.protocol === 'https:' && options.insecureTls
        ? { rejectUnauthorized: false }
        : {}),
    };

    req = requestFn(parsedUrl, requestOptions, (res) => {
      activeRes = res;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          fail(
            new HttpClientError(`HTTP response exceeded maxBytes limit (${maxBytes} bytes)`, {
              code: 'HTTP_RESPONSE_TOO_LARGE',
              statusCode: res.statusCode,
            }),
          );
          res.destroy();
          req?.destroy();
          return;
        }
        chunks.push(buf);
      });

      res.on('error', (error) => {
        fail(
          new HttpClientError(`HTTP response stream error: ${error.message}`, {
            code: 'HTTP_NETWORK_ERROR',
            statusCode: res.statusCode,
            cause: error,
          }),
        );
      });

      res.on('aborted', () => {
        fail(
          new HttpClientError('HTTP response stream aborted prematurely', {
            code: 'HTTP_NETWORK_ERROR',
            statusCode: res.statusCode,
          }),
        );
      });

      res.on('end', () => {
        if (settled) return;
        const statusCode = res.statusCode ?? 0;
        const body = Buffer.concat(chunks, totalBytes);
        const ok = statusCode >= 200 && statusCode < 300;
        if (options.throwOnHttpError && !ok) {
          fail(
            new HttpClientError(`HTTP request failed with status ${statusCode}`, {
              code: 'HTTP_STATUS_ERROR',
              statusCode,
              responseBody: body.toString('utf8'),
            }),
          );
          return;
        }
        succeed({
          ok,
          statusCode,
          headers: res.headers,
          body,
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      fail(
        new HttpClientError(`HTTP request timed out after ${timeoutMs}ms`, {
          code: 'HTTP_TIMEOUT',
        }),
      );
      activeRes?.destroy();
      req?.destroy();
    });

    req.on('error', (error) => {
      fail(
        new HttpClientError(`HTTP request error: ${error.message}`, {
          code: 'HTTP_NETWORK_ERROR',
          cause: error,
        }),
      );
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Performs an HTTP/HTTPS request expecting a JSON response, reusing all timeout,
 * `maxBytes`, and stream-error protections from `requestBytes`.
 */
export async function requestJson<T = unknown>(
  url: string | URL,
  options: HttpRequestOptions = {},
): Promise<HttpJsonResponse<T>> {
  const headers: http.OutgoingHttpHeaders = { ...(options.headers ?? {}) };
  const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === 'accept');
  if (!hasAccept) {
    headers.Accept = 'application/json';
  }

  const response = await requestBytes(url, {
    ...options,
    headers,
  });

  const rawText = response.body.toString('utf8');
  if (!rawText.trim()) {
    return {
      ok: response.ok,
      statusCode: response.statusCode,
      headers: response.headers,
      data: null as T,
      rawText,
    };
  }

  try {
    const data = JSON.parse(rawText) as T;
    return {
      ok: response.ok,
      statusCode: response.statusCode,
      headers: response.headers,
      data,
      rawText,
    };
  } catch (error) {
    throw new HttpClientError(`Failed to parse JSON response from ${String(url)}`, {
      code: 'HTTP_INVALID_JSON',
      statusCode: response.statusCode,
      responseBody: rawText,
      cause: error,
    });
  }
}
