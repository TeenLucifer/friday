import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import {
  isLocalNodeWindows,
  isWindowsRoutingNode,
  mergeRoutingNodes,
  resolveArtifactNodeId,
  resolveMessageArtifactTarget,
  type ArtifactRoutingNode,
} from '@/modules/group-chat/artifactRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';

describe('bidirectional Mac <-> Windows artifact routing', () => {
  const macClientNodes: ArtifactRoutingNode[] = [
    { id: 'local', isLocal: true, status: 'online', displayName: '王锦涛的MacBook Air', hostname: 'MacBook-Air.local' },
    { id: 'node-win', isLocal: false, status: 'online', displayName: 'Win工作机', hostname: 'DESKTOP-TAC2FP7' },
  ];

  const winClientNodes: ArtifactRoutingNode[] = [
    { id: 'local', isLocal: true, status: 'online', displayName: 'DESKTOP-TAC2FP7', hostname: 'DESKTOP-TAC2FP7' },
    { id: 'node-mac', isLocal: false, status: 'online', displayName: '王锦涛的MacBook Air', hostname: 'MacBook-Air.local' },
  ];

  test('isWindowsRoutingNode identifies Windows hostnames/names without false-matching darwin/Mac', () => {
    assert.equal(isWindowsRoutingNode({ id: 'local', displayName: 'DESKTOP-TAC2FP7' }), true);
    assert.equal(isWindowsRoutingNode({ id: 'local', hostname: 'LAPTOP-9988AB' }), true);
    assert.equal(isWindowsRoutingNode({ id: 'node-win', displayName: 'Win工作机' }), true);
    assert.equal(isWindowsRoutingNode({ id: 'local', displayName: '王锦涛的MacBook Air' }), false);
    assert.equal(isWindowsRoutingNode({ id: 'node-mac', hostname: 'darwin-arm64.local' }), false);
  });

  test('isLocalNodeWindows respects explicit localWorkbenchRoot and falls back to local node metadata', () => {
    assert.equal(isLocalNodeWindows(macClientNodes), false);
    assert.equal(isLocalNodeWindows(winClientNodes), true);
    assert.equal(
      isLocalNodeWindows([{ id: 'local', isLocal: true, displayName: '我的主机' }], 'D:\\workbench'),
      true,
    );
    assert.equal(
      isLocalNodeWindows([{ id: 'local', isLocal: true, displayName: 'DESKTOP-CUSTOM' }], '/Users/wangjintao/workbench'),
      false,
    );
  });

  test('mergeRoutingNodes forwards hostname / machineName / remoteHostname from WorkbenchNodeInfo', () => {
    const workbenchNodes: WorkbenchNodeInfo[] = [
      {
        id: 'local',
        isLocal: true,
        status: 'online',
        displayName: '工作站',
        hostname: 'DESKTOP-TAC2FP7',
      },
      {
        id: 'node-mac',
        isLocal: false,
        status: 'online',
        displayName: '主力机',
        remoteHostname: 'MacBook-Air.local',
      },
    ];
    const merged = mergeRoutingNodes(workbenchNodes);
    assert.equal(isLocalNodeWindows(merged), true);
    assert.equal(
      resolveArtifactNodeId('/Users/wangjintao/workbench/宠物项圈/运营交接.md', 'node-mac', merged),
      'node-mac',
    );
  });

  test('Windows client (DESKTOP-TAC2FP7) keeps remote Mac node for synced /Users/... artifacts', () => {
    assert.equal(
      resolveArtifactNodeId('/Users/wangjintao/workbench/宠物项圈/运营交接.md', 'node-mac', winClientNodes),
      'node-mac',
    );
  });

  test('Windows client auto-routes /Users/... attached on local message to paired non-Windows Mac remote', () => {
    assert.equal(
      resolveArtifactNodeId('/Users/wangjintao/workbench/宠物项圈/运营交接.md', 'local', winClientNodes),
      'node-mac',
    );
  });

  test('Windows client routes Windows drive paths (D:\\...) on local or Mac messages to local', () => {
    assert.equal(
      resolveArtifactNodeId('D:\\workbench\\tasks\\adas\\report.md', 'local', winClientNodes),
      'local',
    );
    assert.equal(
      resolveArtifactNodeId('D:/workbench/tasks/adas/report.md', 'node-mac', winClientNodes),
      'local',
    );
  });

  test('Mac client keeps local for /Users/... on local or Windows messages and routes D:\\... to paired Win remote', () => {
    assert.equal(
      resolveArtifactNodeId('/Users/wangjintao/workbench/宠物项圈/运营交接.md', 'local', macClientNodes),
      'local',
    );
    assert.equal(
      resolveArtifactNodeId('/Users/wangjintao/workbench/宠物项圈/运营交接.md', 'node-win', macClientNodes),
      'local',
    );
    assert.equal(
      resolveArtifactNodeId('D:/workbench/tasks/adas/diag.log', 'local', macClientNodes),
      'node-win',
    );
    assert.equal(
      resolveArtifactNodeId('D:/workbench/tasks/adas/diag.log', 'node-win', macClientNodes),
      'node-win',
    );
  });

  test('resolveMessageArtifactTarget forwards localWorkbenchRoot when resolving Windows-hosted Mac artifacts', () => {
    const genericNodes: ArtifactRoutingNode[] = [
      { id: 'local', isLocal: true, status: 'online', displayName: '主机A' },
      { id: 'node-mac', isLocal: false, status: 'online', displayName: '主力本' },
    ];
    const resolved = resolveMessageArtifactTarget({
      artifactPath: '/Users/wangjintao/workbench/宠物项圈/运营交接.md',
      messageNodeId: 'local',
      nodes: genericNodes,
      localWorkbenchRoot: 'D:\\workbench',
    });
    assert.deepEqual(resolved, {
      path: '/Users/wangjintao/workbench/宠物项圈/运营交接.md',
      nodeId: 'node-mac',
    });
  });
});
