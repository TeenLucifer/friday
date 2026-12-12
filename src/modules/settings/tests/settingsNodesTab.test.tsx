import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, test, vi } from 'vitest';

import zhSettings from '@/modules/i18n/locales/zh-CN/settings.json';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';

afterEach(() => {
  cleanup();
});

describe('v3.1.0 Gate 1 Track B Settings UX Remediation', () => {
  test('UX-05 + UX-08: SettingsSidebar exposes「远程机器」tab and zh-CN localizes Vim keybindings', () => {
    const onChange = vi.fn();
    render(<SettingsSidebar activeTab="appearance" onChange={onChange} />);

    const nodesTabBtn = screen.getByTestId('settings-tab-nodes');
    fireEvent.click(nodesTabBtn);
    assert.deepEqual(onChange.mock.calls, [['nodes']]);

    // v3.4.2: About tab removed and folded into footer version + AGPL-3.0-or-later
    assert.equal(screen.queryByTestId('settings-tab-about'), null);
    assert.ok(screen.getByTestId('settings-footer-version').textContent?.includes('AGPL-3.0-or-later'));

    assert.equal(zhSettings.mainTabs.nodes, '远程机器');
    assert.equal(zhSettings.appearanceSettings.codeEditor.vimMode.label, 'Vim 快捷键');
    assert.equal(zhSettings.appearanceSettings.codeEditor.vimMode.label.includes('keybindings'), false);
  });
});
