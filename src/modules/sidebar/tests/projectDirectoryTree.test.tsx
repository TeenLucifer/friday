import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, expect, test, vi } from 'vitest';

import SidebarFileIcon from '@/modules/sidebar/SidebarFileIcon';
import SidebarProjectTree from '@/modules/sidebar/SidebarProjectTree';
import type { Project } from '@/shared/types';
import { api } from '@/shared/api';

const watch = vi.hoisted(() => ({ paths: [] as string[], changed: (_paths: string[]) => {} }));
vi.mock('@/modules/file-tree', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useNodeFileTreeWatch: ({ paths = [], onChange }: { paths?: string[]; onChange: (paths: string[]) => void }) => {
      watch.paths = paths;
      watch.changed = onChange;
    },
  };
});

vi.mock('@/shared/api', () => ({ api: { browseFilesystem: vi.fn(), uploadFilesUrl: (id: string) => `/uploads/${id}`, git: { status: vi.fn(async () => ({ ok: true, json: async () => ({ notGitRepository: true, error: 'Not a git repository' }) })) } } }));
const t = ((_key: string, options?: { defaultValue?: string }) => options?.defaultValue || _key) as TFunction;
const project = (id: string, fullPath: string): Project => ({ projectId: id, fullPath, displayName: fullPath.split(/[\\/]/).pop()! });
const parent = project('parent', String.raw`D:\projects\work`);
const nested = project('nested', String.raw`D:\projects\work\child`);
const other = project('other', String.raw`D:\projects\other`);
const row = (item: Project, toggle: () => void, _expanded: boolean) => {
  return <button data-testid={item.projectId} onClick={toggle}>{item.displayName}</button>;
};
const view = (items = [parent, nested, other], selectedProject: Project | null = null, revealMatches = false) =>
  <SidebarProjectTree projects={items} selectedProject={selectedProject} revealMatches={revealMatches} renderProject={row} t={t} />;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
  vi.mocked(api.browseFilesystem).mockReset().mockResolvedValue({ ok: true, json: async () => ({ suggestions: [] }) } as Response);
  vi.mocked(api.git.status).mockReset().mockImplementation(async () => ({ ok: true, json: async () => ({ error: 'Not a git repository', notGitRepository: true }) }) as Response);
});

test('a successful directory retry clears the previous read error', async () => {
  let failed = true;
  vi.mocked(api.browseFilesystem).mockImplementation(async (directoryPath) => ({
    ok: !failed,
    json: async () => failed
      ? { error: 'Workspace path must be within the allowed workspace root: D:\\projects' }
      : { suggestions: directoryPath === 'D:/projects/work'
        ? [{ name: 'recovered.md', path: `${directoryPath}/recovered.md`, type: 'file' }] : [] },
  }) as Response);
  render(view());
  fireEvent.click(await screen.findByTestId('parent'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  failed = false;
  await act(async () => { watch.changed(['D:/projects/work']); });
  expect(await screen.findByRole('button', { name: 'recovered.md' })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

test('a Git repository discovered below an ordinary project gets its own status without creating another project', async () => {
  const repositoryPath = 'D:/projects/work/claudecodeui';
  vi.mocked(api.browseFilesystem).mockImplementation(async (path) => ({ ok: true, json: async () => ({ suggestions:
    path === 'D:/projects/work' ? [{ name: 'claudecodeui', path: repositoryPath, type: 'directory', isGitRepository: true }]
      : path === repositoryPath ? [{ name: 'index.html', path: `${repositoryPath}/index.html`, type: 'file' }] : [],
  }) }) as Response);
  vi.mocked(api.git.status).mockImplementation(async (_id, _options, requestedPath) => ({ ok: true, json: async () => requestedPath === repositoryPath
    ? { repositoryRoot: repositoryPath, modified: ['index.html'] }
    : { error: 'Not a git repository', notGitRepository: true },
  }) as Response);
  render(view([parent, other]));
  fireEvent.click(await screen.findByTestId('parent'));
  const repository = await screen.findByRole('button', { name: 'claudecodeui' });
  await waitFor(() => expect(repository.closest('[data-directory-path]')?.getAttribute('data-git-status')).toBe('M'));
  expect(screen.getByTestId('parent').closest('[data-directory-path]')?.getAttribute('data-git-status')).toBeNull();
  fireEvent.click(repository);
  const file = await screen.findByRole('button', { name: /^index\.html/ });
  await waitFor(() => expect(file.closest('[data-directory-path]')?.getAttribute('data-git-status')).toBe('M'));
  expect(api.git.status).toHaveBeenCalledWith(parent.projectId, {}, repositoryPath);
});

test('external file changes refresh expanded directories without rebuilding the tree or browsing collapsed branches', async () => {
  let names = ['before.md'];
  vi.mocked(api.browseFilesystem).mockImplementation(async (path) => ({ ok: true, json: async () => ({
    suggestions: path === 'D:/projects/work' ? names.map((name) => ({ name, path: `${path}/${name}`, type: 'file' })) : [],
  }) }) as Response);
  const { container, unmount } = render(view());
  fireEvent.click(await screen.findByTestId('parent'));
  await screen.findByRole('button', { name: 'before.md' });
  const tree = container.querySelector('.monaco-list');
  names = ['before.md', 'new.json'];
  await act(async () => { watch.changed(['D:\\projects\\work']); });
  expect(await screen.findByRole('button', { name: 'new.json' })).toBeTruthy();
  expect(container.querySelector('.monaco-list')).toBe(tree);
  expect(api.browseFilesystem).not.toHaveBeenCalledWith('D:/projects/work/child', true);
  const unchanged = screen.getByRole('button', { name: 'before.md' });
  await act(async () => { watch.changed(['D:/projects/work']); });
  expect(screen.getByRole('button', { name: 'before.md' })).toBe(unchanged);
  names = ['renamed.json'];
  await act(async () => { watch.changed(['D:/projects/work']); });
  expect(await screen.findByRole('button', { name: 'renamed.json' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'before.md' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'new.json' })).toBeNull();
  unmount();
  vi.mocked(api.browseFilesystem).mockClear();
  await act(async () => { watch.changed(['D:/projects/work']); });
  expect(api.browseFilesystem).not.toHaveBeenCalled();
});

test('collapsed folders unsubscribe and reopening catches changes made while hidden', async () => {
  let names = ['first.md'];
  vi.mocked(api.browseFilesystem).mockImplementation(async (path) => ({ ok: true, json: async () => ({
    suggestions: path === 'D:/projects/work' ? names.map((name) => ({ name, path: `${path}/${name}`, type: 'file' })) : [],
  }) }) as Response);
  render(view());
  fireEvent.click(await screen.findByTestId('parent'));
  await screen.findByRole('button', { name: 'first.md' });
  expect(watch.paths).toContain('D:/projects/work');
  expect(watch.paths).not.toContain('D:/projects/work/child');
  await act(async () => { fireEvent.click(screen.getByTestId('parent')); });
  await waitFor(() => expect(watch.paths).not.toContain('D:/projects/work'));
  vi.mocked(api.browseFilesystem).mockClear();
  names = ['reopened.md'];
  await act(async () => { watch.changed(['D:/projects/work']); });
  expect(api.browseFilesystem).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByTestId('parent')); });
  await act(async () => { watch.changed(watch.paths); });
  expect(await screen.findByRole('button', { name: 'reopened.md' })).toBeTruthy();
});

test('the original VS Code tree loads children lazily and opens files without opening an agent', async () => {
  vi.mocked(api.browseFilesystem).mockImplementation(async (path) => ({ ok: true, json: async () => ({ suggestions: path === 'D:/projects/work' ? [
    { name: 'README.md', path: 'D:/projects/work/README.md', type: 'file' },
    { name: 'child', path: 'D:/projects/work/child', type: 'directory' },
  ] : [] }) }) as Response);
  const openFile = vi.fn();
  const browse = vi.fn();
  const { container } = render(<SidebarProjectTree projects={[parent, nested, other]} selectedProject={null} revealMatches={false} renderProject={row} onOpenFile={openFile} onDirectorySelect={browse} t={t} />);
  expect(await screen.findByTestId('parent')).toBeTruthy();
  expect(container.querySelector('.monaco-list')).toBeTruthy();
  expect(api.browseFilesystem).not.toHaveBeenCalledWith('D:/projects/work', true);
  fireEvent.click(screen.getByTestId('parent'));
  expect(browse).toHaveBeenLastCalledWith(parent);
  fireEvent.click(await screen.findByRole('button', { name: 'README.md' }));
  expect(openFile).toHaveBeenCalledWith(String.raw`D:\projects\work\README.md`);
  expect(screen.getAllByTestId('nested')).toHaveLength(1);
  expect(api.browseFilesystem).not.toHaveBeenCalledWith('D:/projects/work/child', true);
  expect(container.querySelector('[data-file-icon="_info"]')).toBeTruthy();
});

test('external file drops highlight their folder and upload to its owning project instead of the selected one', async () => {
  const sent: { url: string; body: FormData }[] = [];
  vi.stubGlobal('XMLHttpRequest', class {
    url = '';
    upload = {};
    status = 200;
    responseText = '{"uploadedCount":1,"requestedFileCount":1}';
    onload?: () => void;
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send(body: FormData) { sent.push({ url: this.url, body }); this.onload?.(); }
  });
  const file = new File(['hello'], '拖入.md', { type: 'text/markdown' });
  const dataTransfer = { types: ['Files'], items: [{ kind: 'file', getAsFile: () => file }], files: [file], dropEffect: 'none' };
  const { container } = render(view([parent, nested, other], other));
  fireEvent.click(await screen.findByTestId('parent'));
  const destination = await screen.findByTestId('nested');
  fireEvent.dragOver(destination, { dataTransfer });
  expect(dataTransfer.dropEffect).toBe('copy');
  expect(container.querySelector('[data-drop-target]')?.getAttribute('data-directory-path')).toBe(nested.fullPath);
  await act(async () => { fireEvent.drop(destination, { dataTransfer }); });
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe('/uploads/nested');
  expect(sent[0].body.get('targetPath')).toBe('');
  expect((sent[0].body.get('files') as File).name).toBe('拖入.md');
  expect(container.querySelector('[data-drop-target]')).toBeNull();
});

test('expansion survives list updates and remounting; selected sessions reveal ancestors', async () => {
  const first = render(view());
  fireEvent.click(await screen.findByTestId('parent'));
  expect(await screen.findByTestId('nested')).toBeTruthy();
  first.rerender(view([{ ...parent, displayName: 'Workspace' }, nested, other]));
  expect(await screen.findByText('Workspace')).toBeTruthy();
  first.unmount();
  const next = render(view());
  expect(await screen.findByTestId('nested')).toBeTruthy();
  fireEvent.click(screen.getByTestId('parent'));
  await waitFor(() => expect(screen.queryByTestId('nested')).toBeNull());
  next.rerender(view([parent, nested, other], nested));
  expect(await screen.findByTestId('nested')).toBeTruthy();
});

test('search reveals matching projects within collapsed branches', async () => {
  const { rerender } = render(view());
  expect(await screen.findByTestId('parent')).toBeTruthy();
  expect(screen.queryByTestId('nested')).toBeNull();
  rerender(view([parent, nested], null, true));
  expect(await screen.findByTestId('nested')).toBeTruthy();
});

test('Windows paths merge case-insensitively while the project id survives renaming', async () => {
  const child = project('child', 'd:/projects/work/child');
  render(view([{ ...parent, displayName: 'Workspace' }, child, other], child));
  expect(await screen.findByTestId('child')).toBeTruthy();
  expect(screen.getByTestId('parent').textContent).toBe('Workspace');
  expect(screen.getAllByText(String.raw`D:\projects`)).toHaveLength(1);
});

test('UNC and POSIX ancestors reveal the selected project', async () => {
  const share = project('share', String.raw`\\server\share\team`);
  const shareChild = project('child', '//server/share/team/child');
  const posix = project('posix', '/work/repo');
  const { rerender } = render(view([share, shareChild, posix], shareChild));
  expect(await screen.findByTestId('child')).toBeTruthy();
  rerender(view([posix, project('home', '/home/repo')], posix));
  expect(await screen.findByTestId('posix')).toBeTruthy();
});


test('externalGitSnapshots decorate flatSingleRoot files and folders without duplicate status polling', async () => {
  const repoRoot = 'D:/projects/work/claudecodeui';
  const syntheticRepo = project('parent', repoRoot);
  vi.mocked(api.browseFilesystem).mockImplementation(async (path) => ({
    ok: true,
    json: async () => ({
      suggestions: path === repoRoot
        ? [
            { name: 'src', path: `${repoRoot}/src`, type: 'directory' },
            { name: 'README.md', path: `${repoRoot}/README.md`, type: 'file' },
            { name: 'new-file.ts', path: `${repoRoot}/new-file.ts`, type: 'file' },
          ]
        : [],
    }),
  }) as Response);

  render(
    <SidebarProjectTree
      projects={[syntheticRepo]}
      selectedProject={syntheticRepo}
      revealMatches={false}
      flatSingleRoot
      externalGitSnapshots={[{
        projectId: 'parent',
        projectPath: repoRoot,
        repositoryRoot: repoRoot,
        observedAt: 100,
        status: {
          modified: ['README.md', 'src/app.ts'],
          untracked: ['new-file.ts'],
          added: [],
          deleted: [],
        },
      }]}
      renderProject={row}
      t={t}
    />,
  );

  const readme = await screen.findByRole('button', { name: /^README\.md/ });
  const untracked = await screen.findByRole('button', { name: /^new-file\.ts/ });
  const srcFolder = await screen.findByRole('button', { name: /^src/ });

  expect(readme.closest('[data-directory-path]')?.getAttribute('data-git-status')).toBe('M');
  expect(untracked.closest('[data-directory-path]')?.getAttribute('data-git-status')).toBe('U');
  expect(srcFolder.closest('[data-directory-path]')?.getAttribute('data-git-status')).toBe('M');
  expect(api.git.status).not.toHaveBeenCalled();
});

test('auto-expands ancestors and marks data-active-file when macOS browseFilesystem returns /private/tmp for /tmp activeFilePath', async () => {
  const wbRoot = '/tmp/friday-gate2-mac-wb';
  const wbReal = '/private/tmp/friday-gate2-mac-wb';
  const wbProject = project('workbench:local', wbRoot);
  vi.mocked(api.browseFilesystem).mockImplementation(async (dirPath) => {
    const suggestions = dirPath === wbRoot
      ? [{ name: 'v350-deoxys', path: `${wbReal}/v350-deoxys`, type: 'directory' }]
      : dirPath === `${wbReal}/v350-deoxys`
        ? [{ name: 'docs', path: `${wbReal}/v350-deoxys/docs`, type: 'directory' }]
        : dirPath === `${wbReal}/v350-deoxys/docs`
          ? [{ name: 'sample.ts', path: `${wbReal}/v350-deoxys/docs/sample.ts`, type: 'file' }]
          : [];
    return {
      ok: true,
      json: async () => ({ suggestions }),
    } as Response;
  });

  render(
    <SidebarProjectTree
      projects={[wbProject]}
      selectedProject={wbProject}
      revealMatches={false}
      expandRootsByDefault
      activeFilePath={`${wbRoot}/v350-deoxys/docs/sample.ts`}
      renderProject={row}
      t={t}
    />,
  );

  const sampleBtn = await screen.findByRole('button', { name: /^sample\.ts/ });
  expect(sampleBtn.closest('[data-directory-path]')?.getAttribute('data-active-file')).toBe('true');
});

test.each([['data.json', '_json'], ['notes.md', '_markdown'], ['photo.png', '_image'], ['photo.jpg', '_image'], ['app.ts', '_typescript'], ['train.py', '_python'], ['README.md', '_info']])('VS Code maps %s to its original Seti glyph', (name, icon) => {
  const { container } = render(<SidebarFileIcon name={name} />);
  const element = container.querySelector('[data-file-icon]')!;
  expect(element.getAttribute('data-file-icon')).toBe(icon);
  expect(element.textContent).toHaveLength(1);
  expect(element.textContent!.codePointAt(0)).toBeGreaterThan(0xe000);
});

test('POSIX tree highlights only the exact filename after a case-only buffer switch', async () => {
  const repo = project('linux', '/lab');
  vi.mocked(api.browseFilesystem).mockImplementation(async () => Response.json({
    suggestions: ['Main.ts', 'main.ts'].map((name) => ({ name, path: '/lab/' + name, type: 'file' })),
  }));
  const tree = (activeFilePath: string) => (
    <SidebarProjectTree projects={[repo]} selectedProject={repo} revealMatches={false} expandRootsByDefault
      activeFilePath={activeFilePath} renderProject={row} t={t} />
  );
  const { rerender } = render(tree('/lab/Main.ts'));
  const first = (await screen.findByRole('button', { name: 'Main.ts' })).closest('[data-directory-path]');
  const second = (await screen.findByRole('button', { name: 'main.ts' })).closest('[data-directory-path]');
  expect(first?.getAttribute('data-active-file')).toBe('true');
  expect(second?.getAttribute('data-active-file')).toBeNull();
  rerender(tree('/lab/main.ts'));
  await waitFor(() => expect(second?.getAttribute('data-active-file')).toBe('true'));
  expect(first?.getAttribute('data-active-file')).toBeNull();
});
