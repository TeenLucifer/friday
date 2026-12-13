import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { useMobileViewportLock } from '@/modules/mobile-chat/hooks/useMobileViewportLock';
import { MobileMessageBubble } from '@/modules/mobile-chat/MobileMessageBubble';
import type { GroupMessage } from '@/shared/types';

class FakeVisualViewport {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft = 0;
  pageTop = 0;
  pageLeft = 0;
  scale = 1;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(width: number, height: number, offsetTop = 0) {
    this.width = width;
    this.height = height;
    this.offsetTop = offsetTop;
  }

  addEventListener(type: string, listener: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: 'resize' | 'scroll') {
    const evt = new Event(type);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(evt);
    }
  }
}

function ViewportHarness({
  initialDraft = '草稿内容不丢失',
  initialListScrollTop = 420,
}: {
  initialDraft?: string;
  initialListScrollTop?: number;
}) {
  const viewport = useMobileViewportLock();
  return (
    <div
      data-testid="viewport-shell"
      data-keyboard-open={viewport.keyboardOpen ? 'true' : 'false'}
      data-top={String(viewport.containerStyle.top ?? '')}
      style={viewport.containerStyle}
    >
      <div
        data-testid="message-list-scroll"
        ref={(el) => {
          if (el && el.dataset.initialized !== '1') {
            el.dataset.initialized = '1';
            el.scrollTop = initialListScrollTop;
          }
        }}
      >
        消息列表
      </div>
      <textarea data-testid="input-a" defaultValue={initialDraft} />
      <input data-testid="input-b" type="text" defaultValue="" />
    </div>
  );
}

describe('v3.4.4 Track 1: useMobileViewportLock keyboard-dismiss top-offset reset & mobile mention pills', () => {
  let fakeVv: FakeVisualViewport;
  let scrollYValue = 0;
  let scrollToSpy: ReturnType<typeof vi.fn>;
  const origVisualViewport = window.visualViewport;
  const origInnerHeight = window.innerHeight;
  const origInnerWidth = window.innerWidth;
  const origScrollTo = window.scrollTo;

  beforeEach(() => {
    vi.useFakeTimers();
    scrollYValue = 0;
    fakeVv = new FakeVisualViewport(393, 793, 0);

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 393 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 793 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: fakeVv });
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => scrollYValue,
    });
    Object.defineProperty(window, 'pageYOffset', {
      configurable: true,
      get: () => scrollYValue,
    });

    scrollToSpy = vi.fn((x: number | ScrollToOptions, y?: number) => {
      const nextY = typeof x === 'number' ? (y ?? 0) : (x?.top ?? 0);
      scrollYValue = nextY;
      fakeVv.offsetTop = nextY;
      document.documentElement.scrollTop = nextY;
      document.body.scrollTop = nextY;
    });
    window.scrollTo = scrollToSpy as unknown as typeof window.scrollTo;

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      return window.setTimeout(() => cb(performance.now()), 16);
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      window.clearTimeout(id);
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: origVisualViewport });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
    window.scrollTo = origScrollTo;
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  });

  test('Edge Case 1: keyboard dismisses while input STILL retains focus -> resets document scroll immediately + rAF + delayed without blurring or losing draft', () => {
    render(<ViewportHarness initialDraft="未发送的草稿" />);
    const inputA = screen.getByTestId('input-a') as HTMLTextAreaElement;
    inputA.focus();
    expect(document.activeElement).toBe(inputA);

    // Keyboard opens and iOS pushes root document up by 38px.
    act(() => {
      fakeVv.height = 460;
      fakeVv.offsetTop = 38;
      scrollYValue = 38;
      document.documentElement.scrollTop = 38;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByTestId('viewport-shell').getAttribute('data-keyboard-open')).toBe('true');

    scrollToSpy.mockClear();

    // User dismisses keyboard WITHOUT blurring inputA (focus stays on inputA, no focusout).
    act(() => {
      fakeVv.height = 793;
      fakeVv.offsetTop = 38;
      scrollYValue = 38;
      document.documentElement.scrollTop = 38;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(20);
    });

    // Immediate reset fired on keyboardOpen: true -> false.
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
    expect(document.documentElement.scrollTop).toBe(0);
    expect(screen.getByTestId('viewport-shell').getAttribute('data-keyboard-open')).toBe('false');
    expect(screen.getByTestId('viewport-shell').getAttribute('data-top')).toBe('0');

    // Simulate iOS WebKit post-animation inertia re-pushing scrollY at +60ms -> delayed fallback catches it.
    scrollToSpy.mockClear();
    scrollYValue = 24;
    fakeVv.offsetTop = 24;
    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);

    // Input remains focused and draft intact.
    expect(document.activeElement).toBe(inputA);
    expect(inputA.value).toBe('未发送的草稿');
  });

  test('Edge Case 2: rapid repeated open/close cancels stale delayed resets when keyboard reopens, then resets cleanly on final close', () => {
    render(<ViewportHarness />);

    // Open #1
    act(() => {
      fakeVv.height = 450;
      fakeVv.offsetTop = 35;
      scrollYValue = 35;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByTestId('viewport-shell').getAttribute('data-keyboard-open')).toBe('true');

    // Close #1 -> starts 80ms / 260ms delayed reset timers.
    act(() => {
      fakeVv.height = 793;
      fakeVv.offsetTop = 35;
      scrollYValue = 35;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(20);
    });
    expect(scrollYValue).toBe(0);

    // Reopen #2 at +40ms (before 80ms/260ms timers expire).
    scrollToSpy.mockClear();
    act(() => {
      fakeVv.height = 450;
      fakeVv.offsetTop = 40;
      scrollYValue = 40;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(300);
    });
    // Must NOT have snapped scroll back to 0 while keyboard #2 is open!
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('viewport-shell').getAttribute('data-keyboard-open')).toBe('true');
    expect(screen.getByTestId('viewport-shell').getAttribute('data-top')).toBe('40px');

    // Final close #2 -> resets cleanly to 0.
    act(() => {
      fakeVv.height = 793;
      fakeVv.offsetTop = 40;
      scrollYValue = 40;
      fakeVv.emit('resize');
      vi.advanceTimersByTime(300);
    });
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
    expect(screen.getByTestId('viewport-shell').getAttribute('data-top')).toBe('0');
  });

  test('Edge Case 3: switching focus between two inputs skips focusout reset until focus leaves editable fields', () => {
    render(<ViewportHarness />);
    const inputA = screen.getByTestId('input-a') as HTMLTextAreaElement;
    const inputB = screen.getByTestId('input-b') as HTMLInputElement;

    inputA.focus();
    scrollToSpy.mockClear();
    scrollYValue = 30;
    fakeVv.offsetTop = 30;

    // Move focus directly from inputA to inputB (focusout on A, activeElement becomes B).
    act(() => {
      fireEvent.focusOut(inputA, { relatedTarget: inputB });
      inputB.focus();
      vi.advanceTimersByTime(300);
    });
    expect(document.activeElement).toBe(inputB);
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Now blur inputB completely to blank area -> focusout resets residual scroll offset.
    act(() => {
      inputB.blur();
      fireEvent.focusOut(inputB, { relatedTarget: null });
      vi.advanceTimersByTime(300);
    });
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
  });

  test('Edge Case 4: resting residual scroll recovery leaves inner message-list scrollTop completely untouched', () => {
    render(<ViewportHarness initialListScrollTop={420} />);
    const listScroll = screen.getByTestId('message-list-scroll');
    expect(listScroll.scrollTop).toBe(420);

    scrollToSpy.mockClear();

    // Simulate stray root window scroll while keyboard is closed (resting state).
    act(() => {
      scrollYValue = 36;
      fakeVv.offsetTop = 36;
      document.documentElement.scrollTop = 36;
      window.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(300);
    });

    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
    expect(document.documentElement.scrollTop).toBe(0);
    // Inner chat message list scroll position must NOT drift or reset to 0!
    expect(listScroll.scrollTop).toBe(420);
  });

  test('Edge Case 5: late 55ms resize/scroll (offsetTop=scrollY=59) after keyboard close while input stays focused is reset cleanly without dropping fallbacks', () => {
    render(<ViewportHarness initialDraft="原样保留的草稿" initialListScrollTop={273} />);
    const inputA = screen.getByTestId('input-a') as HTMLTextAreaElement;
    const listScroll = screen.getByTestId('message-list-scroll');
    inputA.focus();

    // Open keyboard (437px, offsetTop=88).
    act(() => {
      fakeVv.height = 437;
      fakeVv.offsetTop = 88;
      scrollYValue = 88;
      fakeVv.emit('resize');
      fakeVv.emit('scroll');
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByTestId('viewport-shell').getAttribute('data-keyboard-open')).toBe('true');

    // Keyboard closes to 793px while inputA retains focus.
    scrollToSpy.mockClear();
    act(() => {
      fakeVv.height = 793;
      fakeVv.offsetTop = 88;
      scrollYValue = 88;
      fakeVv.emit('resize');
      fakeVv.emit('scroll');
      vi.advanceTimersByTime(20);
    });
    expect(scrollYValue).toBe(0);

    // 55ms later, iOS WebKit emits a late residual resize+scroll with offsetTop=scrollY=59 while focus is still on inputA.
    scrollToSpy.mockClear();
    act(() => {
      vi.advanceTimersByTime(35);
      fakeVv.height = 793;
      fakeVv.offsetTop = 59;
      scrollYValue = 59;
      document.documentElement.scrollTop = 59;
      fakeVv.emit('resize');
      fakeVv.emit('scroll');
      vi.advanceTimersByTime(430);
    });
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
    expect(fakeVv.offsetTop).toBe(0);
    expect(document.activeElement).toBe(inputA);
    expect(inputA.value).toBe('原样保留的草稿');
    expect(listScroll.scrollTop).toBe(273);

    // Later at rest (>300ms after focusin), another stray offsetTop=59 while inputA stays focused also snaps back to 0.
    scrollToSpy.mockClear();
    act(() => {
      fakeVv.height = 793;
      fakeVv.offsetTop = 59;
      scrollYValue = 59;
      fakeVv.emit('resize');
      fakeVv.emit('scroll');
      vi.advanceTimersByTime(310);
    });
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollYValue).toBe(0);
    expect(fakeVv.offsetTop).toBe(0);
  });

  test('Mobile self-bubble renders white-pill #2055AC structured @mention ONLY for structured tokens, never plain @prose', () => {
    const structuredMsg: GroupMessage = {
      msgUid: 'msg-self-mention-1',
      sortKey: '100',
      channelId: 'project:p1',
      senderType: 'user',
      senderName: '黄皮耗子',
      nodeId: 'node-mac',
      nodeName: 'MacBook',
      taskId: null,
      taskTitle: null,
      sessionId: null,
      provider: null,
      kind: 'chat',
      background: null,
      conclusion: null,
      content: '@{agent:node-mac:mew|梦幻} 帮我看一下窄屏下的菜单，普通邮箱 test@example.com 不变胶囊',
      mentions: ['agent:node-mac:mew'],
      artifacts: [],
      needsUserAttention: false,
      createdAt: '2026-12-13T01:30:00.000Z',
    };

    const { container } = render(
      <MobileMessageBubble
        message={structuredMsg}
        channelId="project:p1"
        isGroupChannel
        selfPeerId="node-mac"
      />,
    );

    const bubble = screen.getByTestId('mobile-message-bubble-msg-self-mention-1');
    expect(bubble.className).toContain('bg-[var(--surface-self-bubble)]');

    const pills = container.querySelectorAll('[data-mobile-mention-pill="true"]');
    expect(pills.length).toBe(1);
    const pill = pills[0] as HTMLElement;
    expect(pill.textContent).toBe('@梦幻');
    expect(pill.getAttribute('data-mention-id')).toBe('agent:node-mac:mew');
    expect(pill.className).toContain('bg-[var(--surface-card)]');
    expect(pill.className).toContain('text-[var(--gba-blue)]');
    expect(bubble.textContent).toContain('test@example.com');

    // Plain `@梦幻` without structured token or mentions[] must NOT render as a mention pill.
    const plainMsg: GroupMessage = {
      ...structuredMsg,
      msgUid: 'msg-self-plain-2',
      content: '纯文本 @梦幻 没有结构化身份',
      mentions: [],
    };
    const { container: plainContainer } = render(
      <MobileMessageBubble
        message={plainMsg}
        channelId="project:p1"
        isGroupChannel
        selfPeerId="node-mac"
      />,
    );
    expect(plainContainer.querySelectorAll('[data-mobile-mention-pill="true"]').length).toBe(0);

    // Leading-boundary protection: email local-part before `@mew` (e.g. `test@mew.com`) must NOT be split into a mention pill even when `mentions` includes `mew`.
    const emailMsg: GroupMessage = {
      ...structuredMsg,
      msgUid: 'msg-self-email-3',
      content: '@{agent:node-mac:mew|mew} 请联系 test@mew.com 查看',
      mentions: ['agent:node-mac:mew'],
    };
    const { container: emailContainer } = render(
      <MobileMessageBubble
        message={emailMsg}
        channelId="project:p1"
        isGroupChannel
        selfPeerId="node-mac"
      />,
    );
    const emailPills = emailContainer.querySelectorAll('[data-mobile-mention-pill="true"]');
    expect(emailPills.length).toBe(1);
    expect(emailPills[0]?.textContent).toBe('@mew');
    expect(emailContainer.textContent).toContain('test@mew.com');
  });
});
