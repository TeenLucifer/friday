import { realpath } from 'node:fs/promises';

import type { EditorSyncSubscriber } from '@/modules/editor-sync/editor-sync.bridge.js';
import { validateEditorSyncPath, type EditorSyncPathPolicyOptions } from '@/modules/editor-sync/editor-sync.path-policy.js';
import type { EditorSyncServerMessage } from '@/modules/editor-sync/editor-sync.types.js';
import type { NvimRpcClient } from '@/modules/editor-sync/nvim-rpc-client.js';

const PREVIEW_LIMIT = 1024 * 1024;
const PREVIEW_DELAY_MS = 300;

// No text crosses the RPC boundary on a keystroke. Keep this group independent
// of the cursor hooks which are reinstalled when another tab attaches.
const WATCH_PREVIEW = `
local ch, enable = ...
local name = 'FridayPreview' .. ch
if not enable then
  pcall(vim.api.nvim_del_augroup_by_name, name)
  return
end
local group = vim.api.nvim_create_augroup(name, { clear = true })
local events = { 'TextChanged', 'TextChangedI', 'BufWritePost', 'BufLeave', 'BufFilePost' }
if vim.fn.exists('##TextChangedP') == 1 then table.insert(events, 'TextChangedP') end
vim.api.nvim_create_autocmd(events, {
  group = group,
  callback = function(args)
    if args.buf ~= vim.api.nvim_get_current_buf() then return end
    local ok = pcall(vim.rpcnotify, ch, 'friday_preview_change', args.event)
    if not ok then pcall(vim.api.nvim_del_augroup_by_id, group) end
  end,
})
`;

// Check the active buffer and its byte count in the same Lua turn as the read.
// get_offset at line_count includes a virtual final LF. The preview joins lines
// with LF but does not synthesize a final newline for an empty buffer.
const READ_PREVIEW = `
local expected, limit = ...
local buf = vim.api.nvim_get_current_buf()
local name = vim.api.nvim_buf_get_name(buf)
local uv = vim.uv or vim.loop
if vim.bo[buf].buftype ~= '' or vim.bo[buf].binary or name == '' or uv.fs_realpath(name) ~= expected then
  return false
end
local tick = vim.api.nvim_buf_get_changedtick(buf)
local size = vim.api.nvim_buf_get_offset(buf, vim.api.nvim_buf_line_count(buf))
if size < 0 or size > limit + 1 then return { 'large', tick } end
local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, true), '\\n')
if #text > limit then return { 'large', tick } end
return { name, text, vim.bo[buf].modified, tick }
`;

type Subscription = {
  subscriptionId: string;
  filePath: string;
  physicalPath?: string;
  generation: number;
  timer?: ReturnType<typeof setTimeout>;
};

const ERRORS = {
  PREVIEW_TOO_LARGE: '正文超过 1 MiB，请保存后刷新预览。',
  PREVIEW_NOT_CURRENT: '当前编辑文件已改变，请重新打开预览。',
  PREVIEW_INVALID_PATH: '仅支持工作区内的 Markdown 文件。',
  PREVIEW_UNAVAILABLE: '实时预览暂不可用，请保存后刷新预览。',
} satisfies Record<Extract<EditorSyncServerMessage, { type: 'preview-error' }>['code'], string>;

/** Per-Neovim preview subscriptions owned by EditorSyncBridge. Drafts never use its broadcast channel. */
export class EditorPreview {
  private readonly active = new Map<EditorSyncSubscriber, Subscription>();

  constructor(
    private readonly client: NvimRpcClient,
    private readonly channelId: number,
    private readonly policy: EditorSyncPathPolicyOptions,
  ) {}

  subscribe(send: EditorSyncSubscriber, subscriptionId: string, filePath: string): void {
    const previous = this.active.get(send);
    if (previous) clearTimeout(previous.timer);
    if (!this.active.size) this.client.notify('nvim_exec_lua', [WATCH_PREVIEW, [this.channelId, true]]);
    const sub = { subscriptionId, filePath, generation: 0 };
    this.active.set(send, sub);
    void this.snapshot(send, sub);
  }

  unsubscribe(send: EditorSyncSubscriber, subscriptionId?: string): void {
    const sub = this.active.get(send);
    if (!sub || (subscriptionId !== undefined && sub.subscriptionId !== subscriptionId)) return;
    clearTimeout(sub.timer);
    this.active.delete(send);
    if (!this.active.size) this.client.notify('nvim_exec_lua', [WATCH_PREVIEW, [this.channelId, false]]);
  }

  dispose(): void {
    for (const send of this.active.keys()) this.unsubscribe(send);
  }

  onChange(event: unknown): void {
    for (const [send, sub] of this.active) {
      if (event === 'BufLeave' || event === 'BufFilePost') {
        this.fail(send, sub, 'PREVIEW_NOT_CURRENT');
        continue;
      }
      clearTimeout(sub.timer);
      sub.generation++;
      sub.timer = setTimeout(() => void this.snapshot(send, sub), PREVIEW_DELAY_MS);
    }
  }

  private fail(send: EditorSyncSubscriber, sub: Subscription, code: keyof typeof ERRORS, changedtick?: number): void {
    if (code === 'PREVIEW_INVALID_PATH' || code === 'PREVIEW_NOT_CURRENT') this.unsubscribe(send);
    send({ type: 'preview-error', subscriptionId: sub.subscriptionId, filePath: sub.filePath, code, changedtick, message: ERRORS[code] });
  }

  private async validate(filePath: string): Promise<string | null> {
    if (!/\.md$/i.test(filePath)) return null;
    const result = await validateEditorSyncPath(filePath, this.policy);
    if (!result.valid) return null;
    const physical = await realpath(result.resolvedPath).catch(() => null);
    return physical && /\.md$/i.test(physical) ? physical : null;
  }

  private async snapshot(send: EditorSyncSubscriber, sub: Subscription): Promise<void> {
    const { generation, subscriptionId, filePath } = sub;
    const current = () => this.active.get(send) === sub && sub.generation === generation;
    try {
      const physical = await this.validate(filePath);
      if (!current()) return;
      if (!physical || (sub.physicalPath && sub.physicalPath !== physical)) {
        return this.fail(send, sub, 'PREVIEW_INVALID_PATH');
      }
      sub.physicalPath = physical;
      const result = await this.client.request('nvim_exec_lua', [READ_PREVIEW, [physical, PREVIEW_LIMIT]]);
      if (!current()) return;
      if (result === false) return this.fail(send, sub, 'PREVIEW_NOT_CURRENT');
      if (!Array.isArray(result)) return this.fail(send, sub, 'PREVIEW_UNAVAILABLE');
      if (result[0] === 'large' && Number.isSafeInteger(result[1])) {
        return this.fail(send, sub, 'PREVIEW_TOO_LARGE', result[1]);
      }
      const [name, content, modified, changedtick] = result;
      if (typeof name !== 'string' || typeof content !== 'string' || typeof modified !== 'boolean'
        || !Number.isSafeInteger(changedtick) || content.includes('\0')) {
        return this.fail(send, sub, 'PREVIEW_UNAVAILABLE');
      }
      // Reject redirected symlinks and credentials even when a permitted alias was requested.
      const actual = await this.validate(name);
      const requested = name === filePath ? actual : await this.validate(filePath);
      if (!current()) return;
      if (actual !== physical || requested !== physical) return this.fail(send, sub, 'PREVIEW_INVALID_PATH');
      if (Buffer.byteLength(content) > PREVIEW_LIMIT) return this.fail(send, sub, 'PREVIEW_TOO_LARGE');
      send({ type: 'preview', subscriptionId, filePath, content, modified, changedtick });
    } catch {
      if (current()) this.fail(send, sub, 'PREVIEW_UNAVAILABLE');
    }
  }
}
