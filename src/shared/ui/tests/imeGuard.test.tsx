import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ImeField,
  ImeTextarea,
  canBackgroundStealFocus,
  focusIfNotComposing,
  getActiveImeElement,
  installGlobalImeGuard,
  isImeComposing,
  isImeComposingEvent,
  onImeStateChange,
} from '@/shared/ui';
import { __resetImeGuardForTests } from '@/shared/ui/imeGuard';

beforeEach(() => {
  __resetImeGuardForTests();
});

afterEach(() => {
  cleanup();
  __resetImeGuardForTests();
  vi.restoreAllMocks();
});

describe('imeGuard capture-phase focus protection & Safari Enter guard', () => {
  test('tracks compositionstart/end in capture phase and blocks background focus theft while composing', () => {
    installGlobalImeGuard();
    const states: boolean[] = [];
    const unsubscribe = onImeStateChange((state) => states.push(state.composing));

    const input = document.createElement('input');
    const backgroundBtn = document.createElement('button');
    document.body.appendChild(input);
    document.body.appendChild(backgroundBtn);
    input.focus();

    expect(isImeComposing()).toBe(false);
    expect(canBackgroundStealFocus(backgroundBtn)).toBe(true);

    fireEvent.compositionStart(input);
    expect(isImeComposing()).toBe(true);
    expect(getActiveImeElement()).toBe(input);
    expect(canBackgroundStealFocus(backgroundBtn)).toBe(false);
    expect(canBackgroundStealFocus(input)).toBe(true);

    // Background focus call is blocked and input retains focus.
    const focusSpy = vi.spyOn(backgroundBtn, 'focus');
    expect(focusIfNotComposing(backgroundBtn)).toBe(false);
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);

    // After compositionend, background focus works again with preventScroll: true.
    fireEvent.compositionEnd(input);
    expect(isImeComposing()).toBe(false);
    expect(getActiveImeElement()).toBeNull();
    expect(focusIfNotComposing(backgroundBtn)).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(states).toEqual([true, false]);

    unsubscribe();
    input.remove();
    backgroundBtn.remove();
  });

  test('guards Safari/WebKit post-compositionend Enter within grace window and auto-heals disconnected composing inputs', () => {
    installGlobalImeGuard();
    const input = document.createElement('input');
    document.body.appendChild(input);

    const baseNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(baseNow);

    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input);

    // 10ms after compositionend: Safari Enter is treated as composing!
    expect(
      isImeComposingEvent(
        { key: 'Enter', isComposing: false, target: input },
        { graceMs: 50, now: baseNow + 10 },
      ),
    ).toBe(true);

    // 80ms after compositionend: normal Enter passes through!
    expect(
      isImeComposingEvent(
        { key: 'Enter', isComposing: false, target: input },
        { graceMs: 50, now: baseNow + 80 },
      ),
    ).toBe(false);

    // Unmounting a composing element never permanently poisons isImeComposing().
    fireEvent.compositionStart(input);
    expect(isImeComposing()).toBe(true);
    input.remove();
    expect(isImeComposing()).toBe(false);
  });
});

describe('ImeField & ImeTextarea primitives', () => {
  test('isolates in-progress Chinese IME buffer from parent controlled re-renders and commits once on compositionend', () => {
    const onValueChange = vi.fn();
    const onEnter = vi.fn();
    const onEscape = vi.fn();

    function ControlledHarness() {
      const [text, setText] = useState('初始');
      const [tick, setTick] = useState(0);
      return (
        <div>
          <button type="button" data-testid="rerender-btn" onClick={() => setTick((t) => t + 1)}>
            rerender-{tick}
          </button>
          <ImeField
            data-testid="ime-field"
            value={text}
            onValueChange={(next) => {
              onValueChange(next);
              setText(next);
            }}
            onEnter={onEnter}
            onEscape={onEscape}
          />
        </div>
      );
    }

    render(<ControlledHarness />);
    const input = screen.getByTestId('ime-field') as HTMLInputElement;
    expect(input.value).toBe('初始');

    // Start Chinese IME composition and type pinyin buffer.
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '初始nihao' } });
    expect(onValueChange).not.toHaveBeenCalled();
    expect(input.value).toBe('初始nihao');

    // Parent re-renders with stale controlled value ('初始') -> MUST NOT clobber pinyin buffer!
    fireEvent.click(screen.getByTestId('rerender-btn'));
    expect(input.value).toBe('初始nihao');

    // Enter / Escape while composing do NOT trigger callbacks.
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onEnter).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();

    // Commit Chinese text via compositionend; Chrome's duplicate trailing change is deduplicated.
    fireEvent.change(input, { target: { value: '初始你好' } });
    fireEvent.compositionEnd(input, { target: { value: '初始你好' } });
    fireEvent.change(input, { target: { value: '初始你好' } });

    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith('初始你好');
    expect(input.value).toBe('初始你好');

    // Immediate Safari post-compositionend Enter is blocked; after grace window it fires normally.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 10);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onEnter).not.toHaveBeenCalled();

    vi.spyOn(Date, 'now').mockReturnValue(now + 120);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  test('ImeTextarea renders a textarea and fires normal non-IME changes cleanly', () => {
    const onValueChange = vi.fn();
    render(
      <ImeTextarea
        data-testid="ime-textarea"
        defaultValue=""
        onValueChange={onValueChange}
      />,
    );
    const textarea = screen.getByTestId('ime-textarea');
    expect(textarea.tagName).toBe('TEXTAREA');
    fireEvent.change(textarea, { target: { value: 'hello' } });
    expect(onValueChange).toHaveBeenCalledWith('hello');
  });

  test('ImeField self-heals on blur mid-composition (without compositionend) so future input & Enter/Escape never lock up', () => {
    const onValueChange = vi.fn();
    const onEnter = vi.fn();
    const onEscape = vi.fn();
    const onBlur = vi.fn();

    function BlurHealHarness() {
      const [val, setVal] = useState('初始');
      return (
        <ImeField
          data-testid="blur-ime-field"
          value={val}
          onValueChange={(next) => {
            onValueChange(next);
            setVal(next);
          }}
          onEnter={onEnter}
          onEscape={onEscape}
          onBlur={onBlur}
        />
      );
    }

    render(<BlurHealHarness />);
    const input = screen.getByTestId('blur-ime-field') as HTMLInputElement;
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '初始zhong' } });
    expect(onValueChange).not.toHaveBeenCalled();

    // Blur mid-composition without firing compositionend -> self-heals composition state & forwards onBlur!
    fireEvent.blur(input);
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith('初始zhong');

    // Re-focus and type normally + press Enter & Escape -> all work immediately without permanent lock!
    input.focus();
    fireEvent.change(input, { target: { value: '初始中文' } });
    expect(onValueChange).toHaveBeenLastCalledWith('初始中文');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
