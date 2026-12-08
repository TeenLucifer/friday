import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export type JsonRpcErrorResponse = {
  jsonrpc: '2.0';
  error: {
    code: number;
    message: string;
  };
  id: string | number | null;
};

export type StatelessMcpHttpRouterOptions = {
  /** Human-readable server label for error logs (e.g. `GroupChat`, `Agents`, `Tasks`). */
  name: string;
  /** Endpoint path shown in 405 Method Not Allowed error messages (e.g. `/mcp/group`). */
  endpointPath: string;
  /** Factory creating a fresh stateless `McpServer` instance per POST request. */
  createServer: () => McpServer;
  /** Optional authentication middleware applied before JSON parsing and MCP dispatch. */
  authMiddleware?: RequestHandler;
  /** Express JSON body limit (defaults to `'2mb'`). */
  jsonLimit?: string;
  /** Whether to use JSON response mode on `StreamableHTTPServerTransport` (defaults to `true`). */
  enableJsonResponse?: boolean;
  /** Optional custom error logger (defaults to `console.error`). */
  onError?: (error: unknown) => void;
};

export function createJsonRpcErrorResponse(
  code: number,
  message: string,
  id: string | number | null = null,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    error: { code, message },
    id,
  };
}

/**
 * Wraps a boolean/async MCP request verifier into an Express middleware that
 * rejects unauthorized callers with a JSON-RPC 2.0 401 envelope.
 */
export function createMcpAuthMiddleware(
  verify: (req: Request) => boolean | Promise<boolean>,
  unauthorizedMessage = 'Unauthorized MCP request',
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const allowed = await verify(req);
      if (!allowed) {
        res.status(401).json(createJsonRpcErrorResponse(-32001, unauthorizedMessage));
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Builds a unified stateless Streamable HTTP MCP Express router.
 *
 * Each `POST /` request gets a fresh `McpServer` + `StreamableHTTPServerTransport`
 * pair that is cleaned up when the response closes; `GET /` and `DELETE /` return
 * standard JSON-RPC 405 Method Not Allowed responses.
 */
export function createStatelessMcpHttpRouter(
  options: StatelessMcpHttpRouterOptions,
): express.Router {
  const {
    name,
    endpointPath,
    createServer,
    authMiddleware,
    jsonLimit = '2mb',
    enableJsonResponse = true,
    onError = (error: unknown) => {
      console.error(`[ERROR] ${name} MCP request failed:`, error);
    },
  } = options;

  const router = express.Router();

  if (authMiddleware) {
    router.use(authMiddleware);
  }
  router.use(express.json({ limit: jsonLimit }));

  router.post('/', async (req: Request, res: Response) => {
    let mcpServer: McpServer | null = null;
    let transport: StreamableHTTPServerTransport | null = null;

    try {
      mcpServer = createServer();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse,
      });

      const activeServer = mcpServer;
      const activeTransport = transport;
      res.on('close', () => {
        void activeTransport.close();
        void activeServer.close();
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      onError(error);
      if (transport) {
        void transport.close();
      }
      if (mcpServer) {
        void mcpServer.close();
      }
      if (!res.headersSent) {
        res.status(500).json(createJsonRpcErrorResponse(-32603, 'Internal MCP server error'));
      }
    }
  });

  router.get('/', (_req: Request, res: Response) => {
    res
      .status(405)
      .json(
        createJsonRpcErrorResponse(
          -32000,
          `Method not allowed on stateless ${endpointPath} endpoint. Use POST.`,
        ),
      );
  });

  router.delete('/', (_req: Request, res: Response) => {
    res
      .status(405)
      .json(
        createJsonRpcErrorResponse(
          -32000,
          `Method not allowed on stateless ${endpointPath} endpoint.`,
        ),
      );
  });

  return router;
}
