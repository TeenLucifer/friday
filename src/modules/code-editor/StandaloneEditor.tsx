import { useSearchParams } from 'react-router-dom';

import CodeEditor from '@/modules/code-editor/CodeEditor';

/** Used by App's /editor route to open a file without a terminal or workspace sidebar. */
export default function StandaloneEditor() {
  const [params] = useSearchParams();
  const path = params.get('path');
  const projectPath = params.get('projectPath');
  if (!path || !projectPath) return <div role="alert" className="p-4">Missing file or project path.</div>;
  const line = Number(params.get('line'));
  return <CodeEditor standalone file={{
    path, name: path.replace(/\\/g, '/').split('/').pop() || path,
    projectPath, projectId: params.get('projectId') || undefined,
    line: Number.isInteger(line) && line > 0 ? line : undefined,
  }} onClose={() => window.close()} />;
}
