// Literal shipped paragraphs only. A customized paragraph remains part of the employee's profile.
const LEGACY_DEFAULT_PARAGRAPHS = new Set([
  '负责前端、后端、桌面端、数据库与工程基建的端到端设计与实现；遵循模块边界，保证接口兼容与数据一致性，交付前自测类型检查、Lint 与自动化单测。',
  '负责模型调研、数据与评测管线、训练/推理优化、部署上板及量化指标对比的端到端闭环；实验记录需包含可复现参数、同口径基准对比与结论沉淀。',
  '负责需求澄清、项目拆解与排期协同、进度与风险跟踪、核心链路回归与边界场景测试、验收把控及结项文档沉淀，确保高质量交付闭环。',
  '负责前端/后端/桌面端/全栈工程实现、数据库 Schema 迁移、API 与系统告警排查，交付前完成类型检查、Lint 与单测验证。',
  '负责模型调研、算法设计、数据与评测管线、GPU 训练与推理优化、多模态工作流与量化指标对比沉淀。',
  '负责产品与竞品调研、压测与测试方案、核心链路回归验收、缺陷复现定位、述职/结项文档沉淀与质量把关。',
]);

/** Remove generated occupation metadata while preserving custom sections and original line endings. */
export function migrateGeneratedProfile(content: string, id: string, isCoordinator: boolean): string {
  const lines = content.split(/(?<=\n)/);
  const idLine = lines.findIndex((line, i) => i < 10 && line.trim() === '- **人员 ID**：`' + id + '`');
  if (idLine < 0 || !lines[idLine + 2]?.startsWith('- **个人工作空间**：')) return content;
  const header = lines[idLine + 1];
  const category = /^- \*\*职能分类\*\*：`([^`]+)`$/.exec(header.trim());
  if (!category) return content;
  const eol = header.endsWith('\r\n') ? '\r\n' : '\n';
  lines[idLine + 1] = isCoordinator ? '- **身份**：总控' + eol : '';
  const headings = [
    '## 职能定位与交付规范（' + category[1] + '）',
    '## 职能职责（来自「' + category[1] + '」模板）',
  ];
  // A customized global template can have its own 职责定位 section. Match a
  // category-specific heading first and accept the generic fallback only with shipped text.
  let index = lines.findIndex((line, i) => i > idLine && headings.includes(line.trimEnd()));
  if (index < 0) {
    index = lines.findIndex((line, i) => i > idLine && line.trimEnd() === '## 职责定位'
      && LEGACY_DEFAULT_PARAGRAPHS.has(lines[i + 2]?.trimEnd()));
  }
  if (index >= 0) {
    const body = index + 2;
    if (lines[index + 1]?.trim() === '' && LEGACY_DEFAULT_PARAGRAPHS.has(lines[body]?.trimEnd())) {
      lines.splice(index, lines[body + 1]?.trim() === '' ? 4 : 3);
    } else {
      lines[index] = (isCoordinator ? '## 总控职责' : '## 个人说明') + eol;
    }
  }
  return lines.join('');
}
