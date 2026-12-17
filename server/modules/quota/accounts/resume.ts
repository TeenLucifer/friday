import { createReadStream, lstatSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { QuotaResumeCompatibilityInput, QuotaResumeCompatibilityResult } from '@/modules/quota/quota.vault-port.js';
import type { NativeProfile } from '@/modules/quota/accounts/profiles.js';

function blocked(reasonCode: QuotaResumeCompatibilityResult['reasonCode']): QuotaResumeCompatibilityResult {
  return { compatible: false, reasonCode, message: '未确认原会话可续接，已保留绑定。请检查配置或切回上一账号。' };
}

/** Read-only preflight after quota-control has resolved the bound transcript.
 * A local pass cannot guarantee the upstream accepts a prior signature. */
export async function checkResume(
  input: QuotaResumeCompatibilityInput, active: string | undefined, profile: NativeProfile | null,
): Promise<QuotaResumeCompatibilityResult> {
  const { provider, transcriptPath: file, sessionId, targetAccountId, cwd } = input;
  if (!profile || (targetAccountId && active !== targetAccountId)) return blocked('provider_mismatch');
  if (!sessionId || !file || !path.isAbsolute(file)) return blocked('transcript_unreadable');
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || !stat.size) return blocked('transcript_unreadable');
    const stream = createReadStream(file, { encoding: 'utf8' });
    let identified = false;
    let parsed = false;
    try {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object') return blocked('transcript_unreadable');
        parsed = true;
        if (provider === 'codex') {
          if (row.type === 'session_meta') {
            if (row.payload?.id !== sessionId) return blocked('provider_mismatch');
            if ((row.payload.model_provider || 'openai') !== (profile.settings.model_provider || 'openai')) {
              return blocked('provider_mismatch');
            }
            identified = true;
          }
          if (row.payload?.encrypted_content && typeof row.payload.encrypted_content !== 'string') {
            return blocked('encrypted_reasoning_incompatible');
          }
        } else if (provider === 'claude') {
          if (row.sessionId === sessionId) identified = true;
          if (Array.isArray(row.message?.content) && row.message.content.some((block: { type?: string; signature?: string }) =>
            block?.type === 'thinking' && !block.signature)) return blocked('thinking_incompatible');
        } else {
          if (row.conversationId && row.conversationId !== sessionId) return blocked('provider_mismatch');
          const workspace = row.workspaceUri ?? row.workspacePath ?? row.cwd;
          if (typeof workspace === 'string' && workspace) {
            const directory = workspace.startsWith('file:') ? fileURLToPath(workspace) : workspace;
            if (!cwd || path.relative(cwd, directory)) return blocked('workspace_mismatch');
          }
          identified = row.conversationId === sessionId || file.split(path.sep).includes(sessionId) || identified;
        }
      }
    } finally {
      stream.destroy();
    }
    if (!parsed || !identified) return blocked('transcript_unreadable');
    return { compatible: true };
  } catch { return blocked('transcript_unreadable'); }
}
