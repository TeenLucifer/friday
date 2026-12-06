import { act, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import VditorMarkdown from '@/modules/code-editor/VditorMarkdown';

const library = vi.hoisted(() => ({ options: {} as { after: () => void; input: (value: string) => void; blur: (value: string) => void }, getValue: vi.fn(() => '# original\n'), setValue: vi.fn() }));
vi.mock('vditor', () => ({ default: class {
  constructor(_host: HTMLElement, options: typeof library.options) { library.options = options; }
  getValue = library.getValue;
  setValue = library.setValue;
  setTheme() {}
  destroy() {}
} }));

test('pending edits can be read synchronously, and disposed library callbacks cannot overwrite source edits', () => {
  const change = vi.fn();
  const readValueRef = { current: null as (() => string) | null };
  const view = render(<VditorMarkdown value="# original" path="D:/repo/a.md" projectId="p1" dark fontSize={14} onChange={change} readValueRef={readValueRef} />);
  act(() => library.options.after());
  expect(readValueRef.current?.(), 'an untouched file keeps its original formatting').toBe('# original');
  library.getValue.mockReturnValue('# pending edit\n');
  expect(readValueRef.current?.()).toBe('# pending edit\n');
  act(() => library.options.input('# edited\n'));
  expect(change).toHaveBeenLastCalledWith('# edited\n');
  view.unmount();
  library.options.input('late input');
  library.options.blur('late blur');
  expect(change).toHaveBeenCalledTimes(1);
  expect(readValueRef.current).toBeNull();
});
