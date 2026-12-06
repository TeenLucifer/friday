import express from 'express';
import type { Request, Response } from 'express';

import type { TasksService } from '@/modules/tasks/tasks.service.js';
import type {
  cleanupIdleUnboundDispatchPtys,
  DispatchManagedPtyInput,
  DispatchManagedPtyResult,
  getManagedPtySnapshot,
  listManagedPtySnapshotsForTask,
} from '@/modules/websocket/index.js';

export const DISPATCH_API_GONE_CODE = 'DISPATCH_API_GONE';
export const DISPATCH_API_GONE_MESSAGE =
  '该派活 API 已下线，请统一通过 friday-group MCP 的 list_group_members 与 send_group_message（单聊）进行跨会话通信';

export type TasksDispatchDependencies = {
  workbenchRoot?: string;
  tasksService?: TasksService;
  resolveProviderSessionId?: (sessionId: string, provider: string) => string | null | undefined;
  dispatchPty?: (input: DispatchManagedPtyInput) => DispatchManagedPtyResult;
  getPtySnapshot?: typeof getManagedPtySnapshot;
  listTaskPtySnapshots?: typeof listManagedPtySnapshotsForTask;
  cleanupUnboundPtys?: typeof cleanupIdleUnboundDispatchPtys;
};

/**
 * Decommissioned `/api/tasks/:taskId/dispatch` sub-router.
 *
 * External HTTP dispatching has been retired in favor of the transparent `friday-group`
 * MCP communication bus (`list_group_members` + `send_group_message` 1-on-1 DMs).
 * Internal PTY management (`dispatchManagedPtySession` in `server/modules/websocket/`)
 * remains intact for the group-chat coordinator and terminal pool.
 */
export function createTasksDispatchRouter(_dependencies?: TasksDispatchDependencies): express.Router {
  const router = express.Router({ mergeParams: true });

  router.use((_request: Request, response: Response) => {
    response.status(410).json({
      success: false,
      code: DISPATCH_API_GONE_CODE,
      error: {
        code: DISPATCH_API_GONE_CODE,
        message: DISPATCH_API_GONE_MESSAGE,
      },
    });
  });

  return router;
}
