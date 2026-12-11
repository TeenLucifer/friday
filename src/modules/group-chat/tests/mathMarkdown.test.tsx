import assert from 'node:assert/strict';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { GroupChatMessageCard } from '@/modules/group-chat/GroupChatMessageCard';
import { preprocessMathMarkdown } from '@/modules/group-chat/mathMarkdown';
import type { GroupMessage } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
  NodeManagerModal: () => null,
}));

vi.mock('@/modules/group-chat/context/GroupChatContext', () => ({
  useGroupChatOptional: () => null,
}));

afterEach(() => {
  cleanup();
});

function makeMessage(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    sortKey: '0000000000001:0000:msg-1',
    msgUid: 'msg-math-1',
    channelId: 'project:local:demo',
    senderType: 'member',
    senderName: '工程 1 号',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'demo',
    taskTitle: 'Demo',
    sessionId: 's1',
    provider: 'agy',
    kind: 'chat',
    background: null,
    conclusion: null,
    content: '',
    artifacts: [],
    mentions: [],
    needsUserAttention: false,
    createdAt: '2026-12-07T06:30:00.000Z',
    ...overrides,
  };
}

function renderMessageCard(content: string, overrides: Partial<GroupMessage> = {}) {
  return render(
    <GroupChatMessageCard
      message={makeMessage({ content, ...overrides })}
      onOpenArtifact={vi.fn()}
    />,
  );
}

test('preprocessMathMarkdown preserves fenced code blocks and inline code spans verbatim', () => {
  const input = [
    '正文行内公式 $e^x$ 与 \\(a+b\\)',
    '行内代码 `$e^x$` 和 ``$$a+b$$`` 与 `\\(x\\)` 和 `$PATH`',
    '```bash',
    'echo $PATH $(PODNAME) ${FOO} $e^x$ $$x^2$$ \\(a\\) \\[b\\]',
    '```',
    '~~~sh',
    'export PRICE="$10 to $20" # $x_1 + x_2$',
    '~~~',
  ].join('\n');

  const out = preprocessMathMarkdown(input);
  assert.ok(out.includes('`$e^x$`'));
  assert.ok(out.includes('``$$a+b$$``'));
  assert.ok(out.includes('`\\(x\\)`'));
  assert.ok(out.includes('`$PATH`'));
  assert.ok(out.includes('echo $PATH $(PODNAME) ${FOO} $e^x$ $$x^2$$ \\(a\\) \\[b\\]'));
  assert.ok(out.includes('export PRICE="$10 to $20" # $x_1 + x_2$'));
  assert.ok(out.includes('$e^x$'));
  assert.ok(out.includes('$a+b$'));
});

test('GroupChatMessageCard renders inline $...$, \\(...\\), and display $$...$$ / \\[...\\] with KaTeX', () => {
  const content = [
    '常用公式：$e^x$、$1/\\sqrt{d}$、$s_Q \\times s_K$、$\\frac{a}{b}$、$x_1 + x_2 = y$。',
    '标准定界符行内：\\(e^{i\\pi} + 1 = 0\\)，以及带中文 \\(\\text{损失} = \\frac{1}{n}\\)。',
    '',
    '$$',
    '\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V',
    '$$',
    '',
    '单行块级：$$\\sum_{i=1}^{n} x_i$$',
    '',
    '\\[ \\frac{\\partial L}{\\partial w} = 0 \\]',
  ].join('\n');

  const { container } = renderMessageCard(content);
  const katexNodes = container.querySelectorAll('.katex');
  const displayNodes = container.querySelectorAll('.katex-display');

  // 7 inline formulas + 3 display blocks = 10 rendered KaTeX elements
  assert.equal(katexNodes.length, 10);
  assert.equal(displayNodes.length, 3);
});

test('GroupChatMessageCard does not misrender prices, spaced dollars, or shell variables as math', () => {
  const content = [
    '价格示例：$10、$50.00、从 $10 涨到 $20、从$10到$20、区间 $10-$20。',
    '空格示例：$ a $ 不应触发公式。',
    'Shell 变量：$PATH、把 $PATH 和 $HOME 配好、$PATH:$HOME。',
    '命令替换：$(PODNAME)、部署 $(PODNAME) 和 $(NAMESPACE)、$(PODNAME)/$(NAMESPACE)。',
    '花括号变量：${FOO}、变量 ${FOO} 与 ${BAR}、${FOO}/${BAR}。',
  ].join('\n\n');

  const { container } = renderMessageCard(content);
  assert.equal(container.querySelectorAll('.katex').length, 0);

  const text = screen.getByTestId('group-message-body').textContent ?? '';
  assert.ok(text.includes('从 $10 涨到 $20'));
  assert.ok(text.includes('从$10到$20'));
  assert.ok(text.includes('$10-$20'));
  assert.ok(text.includes('$50.00'));
  assert.ok(text.includes('$ a $'));
  assert.ok(text.includes('$PATH:$HOME'));
  assert.ok(text.includes('$(PODNAME)'));
  assert.ok(text.includes('$(PODNAME)/$(NAMESPACE)'));
  assert.ok(text.includes('${FOO}/${BAR}'));
});

test('GroupChatMessageCard keeps price literal while rendering valid inline math in the same sentence', () => {
  const { container } = renderMessageCard('单次成本 $10，对应公式 $x_1 + x_2 = y$，上限 $20。');
  const katexNodes = container.querySelectorAll('.katex');
  assert.equal(katexNodes.length, 1);

  const text = screen.getByTestId('group-message-body').textContent ?? '';
  assert.ok(text.includes('单次成本 $10'));
  assert.ok(text.includes('上限 $20'));
});

test('GroupChatMessageCard keeps code block and inline code $ expressions unrendered', () => {
  const content = [
    '行内代码 `$e^x$` 和 `$PATH`。',
    '',
    '```bash',
    'echo "$PATH $(PODNAME) $e^x$ $$x^2$$"',
    '```',
  ].join('\n');

  const { container } = renderMessageCard(content);
  assert.equal(container.querySelectorAll('.katex').length, 0);
  const codeText = container.querySelector('pre code')?.textContent ?? '';
  assert.ok(codeText.includes('$PATH $(PODNAME) $e^x$ $$x^2$$'));
});

test('GroupChatMessageCard tolerates malformed LaTeX without crashing and renders math in report conclusions', () => {
  const { container: malformedContainer } = renderMessageCard(
    '畸形公式：$\\frac{1}{$ 与 $$\\begin{matrix} a & b$$ 仍然安全展示。',
  );
  assert.ok(malformedContainer.querySelector('[data-testid="group-message-body"]'));
  assert.ok((malformedContainer.textContent ?? '').includes('仍然安全展示'));

  cleanup();

  const { container: reportContainer } = renderMessageCard('', {
    msgUid: 'msg-2',
    sortKey: '0000000000002:0000:msg-2',
    kind: 'report',
    background: '验证报告场景',
    conclusion: '收敛误差满足 $\\epsilon < 10^{-5}$。',
  });
  assert.equal(reportContainer.querySelectorAll('.katex').length, 1);
});
