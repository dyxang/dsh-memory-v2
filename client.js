/**
 * dsh-memory — Client half.
 *
 * Registers the settings page at Settings → Memory. It talks to the Host only
 * through the loopback `/memory/*` JSON routes; no Harness Client package is
 * imported. Styling uses the host `--dsw-alias-*` theme variables so the page
 * follows light and dark themes. Every visible string comes from the locale
 * dictionaries registered below.
 *
 * @module dsh-memory/client
 */

window.__ModuleLoader__.load({
  id: '@dyxang/dsh-memory-v2',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useState } = React;
    const h = React.createElement;

    /** Locale namespace owned by this plugin. */
    const NS = 'dsh-memory';

    /** Loopback routes served by host/routes.js. */
    const API = {
      status: '/memory/status',
      files: '/memory/files',
      file: '/memory/file',
      update: '/memory/file/update',
      lineDelete: '/memory/file/line-delete',
      discard: '/memory/file/discard',
      restore: '/memory/file/restore',
      deleteFile: '/memory/file/delete',
      trash: '/memory/trash',
      trashRestore: '/memory/trash/restore',
      trashEmpty: '/memory/trash/empty',
      graph: '/memory/graph',
      audit: '/memory/audit',
      maintenancePlan: '/memory/maintenance/plan',
      maintenanceApply: '/memory/maintenance/apply',
    };

    const DICTIONARIES = {
      en: {
        'entry.label': 'Memory',
        'page.title': 'Memory',
        'page.subtitle': 'Browse, edit, and maintain long-term agent memories.',
        'page.storageRoot': 'Storage root',
        'page.roots': 'Memory root',
        'page.refresh': 'Refresh',
        'page.loading': 'Loading memory status…',
        'page.statusError': 'Could not load memory status: {error}',
        'page.noRoots': 'No memory roots are available yet.',
        'page.retry': 'Retry',
        'page.renderFailed': 'The memory page failed to render.',
        'tab.list': 'Memories',
        'tab.graph': 'Graph',
        'tab.maintenance': 'Maintenance',
        'tab.trash': 'Trash',
        'root.user': 'User (all workspaces)',
        'root.project': 'Project',
        'root.session': 'Session',
        'list.loading': 'Loading memories…',
        'list.error': 'Could not load memories: {error}',
        'list.search': 'Search title, description, tags, body',
        'list.filter.scope': 'Scope',
        'list.filter.status': 'Status',
        'list.filter.type': 'Type',
        'list.filter.layer': 'Layer',
        'list.filter.tag': 'Tag',
        'list.filter.all': 'All',
        'list.filter.clear': 'Clear filters',
        'list.empty': 'No memories match the filters.',
        'list.count': '{shown} of {total} memories',
        'list.usage.alwaysOn': 'Always-on rules: {lines}/{maxLines} lines, {chars}/{maxChars} chars',
        'list.usage.index': 'Root index: {lines}/{maxLines} lines, {chars}/{maxChars} chars',
        'list.usage.mergedIndex': 'Merged index: {lines}/{maxLines} lines, {chars}/{maxChars} chars',
        'list.usage.active': 'Active on-file memories: {count}/{max}',
        'list.selectHint': 'Select a memory to view its details.',
        'status.active': 'Active',
        'status.invalid': 'Discarded',
        'layer.always-on': 'Always-on',
        'layer.on-file': 'On-file',
        'type.semantic': 'Semantic',
        'type.episodic': 'Episodic',
        'type.procedural': 'Procedural',
        'scope.user': 'User',
        'scope.project': 'Project',
        'scope.all': 'All',
        'detail.loading': 'Loading memory…',
        'detail.error': 'Could not load memory: {error}',
        'detail.name': 'Name',
        'detail.file': 'File',
        'detail.title': 'Title',
        'detail.description': 'Description',
        'detail.tags': 'Tags',
        'detail.type': 'Type',
        'detail.layer': 'Layer',
        'detail.status': 'Status',
        'detail.scope': 'Scope',
        'detail.created': 'Created',
        'detail.updated': 'Updated',
        'detail.source': 'Source',
        'detail.supersedes': 'Supersedes',
        'detail.revision': 'Revision',
        'detail.invalidBanner': 'This memory is discarded: it is out of the index and default retrieval. Restore it to make it active again.',
        'detail.formatErrors': 'Format errors: {errors}',
        'detail.refresh': 'Reload',
        'detail.body': 'Body',
        'detail.body.empty': '(empty body)',
        'detail.body.alwaysOnHint': 'Each non-empty line is one always-on rule. Delete a line to remove that rule.',
        'detail.line.delete': 'Delete line',
        'detail.line.deleting': 'Deleting…',
        'detail.line.empty': '(blank line)',
        'detail.line.aria': 'Delete body line {line}',
        'detail.links': 'Links',
        'detail.links.out': 'Outgoing',
        'detail.links.back': 'Backlinks',
        'detail.links.sameTag': 'Same tag',
        'detail.links.none': 'No links or neighbors.',
        'detail.actions': 'Actions',
        'detail.action.edit': 'Edit',
        'detail.action.discard': 'Discard',
        'detail.action.restore': 'Restore',
        'detail.action.delete': 'Delete to trash',
        'detail.action.working': 'Working…',
        'detail.action.error': 'Action failed: {error}',
        'detail.action.done': 'Done.',
        'detail.action.deleteConfirm': 'Move {file} to the trash?',
        'detail.action.alwaysOnNoDiscard': 'The always-on file cannot be discarded. Delete rule lines instead.',
        'detail.edit.heading': 'Edit memory',
        'detail.edit.title': 'Title',
        'detail.edit.description': 'Description',
        'detail.edit.tags': 'Tags (comma separated)',
        'detail.edit.body': 'Body',
        'detail.edit.save': 'Save',
        'detail.edit.saving': 'Saving…',
        'detail.edit.cancel': 'Cancel',
        'detail.edit.stale': 'This memory changed on disk. It was reloaded; review it and try again.',
        'detail.edit.staleReloaded': 'The file was reloaded from disk and your draft is kept. Review it and save again if it is still correct.',
        'detail.edit.error': 'Save failed: {error}',
        'detail.edit.saved': 'Saved.',
        'detail.edit.titleRequired': 'Title is required.',
        'detail.edit.descriptionRequired': 'Description is required.',
        'detail.edit.tagsRequired': 'At least one tag is required.',
        'graph.loading': 'Loading graph…',
        'graph.error': 'Could not load graph: {error}',
        'graph.empty': 'No memories to draw.',
        'graph.hint': 'Click a node to open its memory. Solid lines connect active memories; dashed lines involve discarded memories.',
        'graph.note.user': 'User view shows user memories only.',
        'graph.note.project': 'Project view merges user and project memories.',
        'graph.isolated': 'Isolated active nodes: {count}',
        'graph.legend': 'Legend',
        'graph.legend.tag': 'Shared tag',
        'graph.legend.link': 'Link [[name]]',
        'graph.legend.supersedes': 'Supersedes',
        'graph.legend.active': 'Active (solid)',
        'graph.legend.invalid': 'Discarded (dashed)',
        'graph.nodeAria': 'Open memory {title}',
        'maint.intro': 'Maintenance is manual. The structural audit is read-only. Generating proposals calls the model once; nothing changes until you select proposals and apply them.',
        'maint.backupHint': 'Applying proposals first backs up both roots under .backup/<timestamp>-maintenance/.',
        'maint.audit.title': 'Structural audit',
        'maint.audit.run': 'Run audit',
        'maint.audit.loading': 'Running audit…',
        'maint.audit.error': 'Audit failed: {error}',
        'maint.audit.summary': '{errors} errors, {warnings} warnings',
        'maint.audit.clean': 'No structural issues found.',
        'maint.audit.severity.error': 'Error',
        'maint.audit.severity.warn': 'Warning',
        'maint.plan.title': 'Maintenance proposals',
        'maint.plan.run': 'Generate proposals (calls the model)',
        'maint.plan.loading': 'Generating proposals…',
        'maint.plan.error': 'Could not generate proposals: {error}',
        'maint.plan.modelError': 'Model notice: {error}',
        'maint.plan.empty': 'The model returned no proposals.',
        'maint.plan.count': '{count} proposals',
        'maint.plan.selectAll': 'Select all',
        'maint.plan.clearAll': 'Clear selection',
        'maint.plan.selectAria': 'Select proposal {id}',
        'maint.plan.targets': 'Targets',
        'maint.plan.rationale': 'Rationale',
        'maint.plan.changes': 'Changes',
        'maint.plan.changes.none': 'No field changes listed.',
        'maint.plan.apply': 'Apply selected ({count})',
        'maint.plan.applying': 'Applying…',
        'maint.plan.applyError': 'Apply failed: {error}',
        'maint.plan.applyConfirm': 'Apply {count} selected proposals? Both roots are backed up first.',
        'maint.plan.noneSelected': 'Select at least one proposal first.',
        'maint.plan.defaultSelectionHint': 'Only low-risk proposals (update, retag, link) are ticked by default; tick discard, delete, merge, or move-scope explicitly if you want them applied.',
        'maint.result.title': 'Apply result',
        'maint.result.applied': 'Applied: {count}',
        'maint.result.skipped': 'Skipped: {count}',
        'maint.result.errors': 'Errors: {count}',
        'maint.result.backups': 'Backups',
        'maint.result.appliedItem': '{id} ({kind}) applied',
        'maint.result.skippedItem': '{id} ({kind}) skipped: {reason}',
        'maint.result.errorItem': '{id} ({kind}) failed: {error}',
        'maint.kind.update': 'Update',
        'maint.kind.retag': 'Retag',
        'maint.kind.link': 'Link',
        'maint.kind.merge': 'Merge',
        'maint.kind.discard': 'Discard',
        'maint.kind.delete': 'Delete',
        'maint.kind.move-scope': 'Move scope',
        'trash.loading': 'Loading trash…',
        'trash.error': 'Could not load trash: {error}',
        'trash.empty': 'Trash is empty.',
        'trash.batch': 'Batch {batch}',
        'trash.restore': 'Restore',
        'trash.restored': 'Restored {file}.',
        'trash.emptyBatch': 'Empty batch',
        'trash.emptyAll': 'Empty all trash',
        'trash.emptyBatchConfirm': 'Permanently delete batch {batch}?',
        'trash.emptyAllConfirm': 'Permanently delete every batch in the trash?',
        'trash.emptied': 'Trash emptied.',
        'trash.actionError': 'Trash action failed: {error}',
        'common.none': '—',
        'common.unknown': 'Unknown',
        'common.httpError': 'Request failed (HTTP {status})',
        'common.requestFailed': 'Request failed',
      },
      zh: {
        'entry.label': '记忆',
        'page.title': '记忆',
        'page.subtitle': '浏览、编辑与整理长期记忆。',
        'page.storageRoot': '存储根',
        'page.roots': '记忆根',
        'page.refresh': '刷新',
        'page.loading': '正在加载记忆状态…',
        'page.statusError': '无法加载记忆状态：{error}',
        'page.noRoots': '目前没有可用的记忆根。',
        'page.retry': '重试',
        'page.renderFailed': '记忆页面渲染失败。',
        'tab.list': '记忆',
        'tab.graph': '关系图',
        'tab.maintenance': '整理',
        'tab.trash': '回收站',
        'root.user': '用户（跨工作区）',
        'root.project': '项目',
        'root.session': '会话',
        'list.loading': '正在加载记忆…',
        'list.error': '无法加载记忆：{error}',
        'list.search': '搜索标题、描述、标签、正文',
        'list.filter.scope': '作用域',
        'list.filter.status': '状态',
        'list.filter.type': '类型',
        'list.filter.layer': '注入层',
        'list.filter.tag': '标签',
        'list.filter.all': '全部',
        'list.filter.clear': '清除筛选',
        'list.empty': '没有符合筛选条件的记忆。',
        'list.count': '共 {total} 条，显示 {shown} 条',
        'list.usage.alwaysOn': '常驻规则：{lines}/{maxLines} 行，{chars}/{maxChars} 字符',
        'list.usage.index': '当前根索引：{lines}/{maxLines} 行，{chars}/{maxChars} 字符',
        'list.usage.mergedIndex': '合并索引：{lines}/{maxLines} 行，{chars}/{maxChars} 字符',
        'list.usage.active': '激活按需记忆：{count}/{max}',
        'list.selectHint': '选择一条记忆查看详情。',
        'status.active': '激活',
        'status.invalid': '已丢弃',
        'layer.always-on': '常驻',
        'layer.on-file': '按需',
        'type.semantic': '事实',
        'type.episodic': '经历',
        'type.procedural': '做法',
        'scope.user': '用户',
        'scope.project': '项目',
        'scope.all': '全部',
        'detail.loading': '正在加载记忆…',
        'detail.error': '无法加载记忆：{error}',
        'detail.name': '名称',
        'detail.file': '文件',
        'detail.title': '标题',
        'detail.description': '描述',
        'detail.tags': '标签',
        'detail.type': '类型',
        'detail.layer': '注入层',
        'detail.status': '状态',
        'detail.scope': '作用域',
        'detail.created': '创建',
        'detail.updated': '更新',
        'detail.source': '来源',
        'detail.supersedes': '替代',
        'detail.revision': '版本',
        'detail.invalidBanner': '这条记忆已丢弃：已移出索引和默认检索。恢复后重新激活。',
        'detail.formatErrors': '格式错误：{errors}',
        'detail.refresh': '重新加载',
        'detail.body': '正文',
        'detail.body.empty': '（正文为空）',
        'detail.body.alwaysOnHint': '每个非空行是一条常驻规则，删除某行即移除该规则。',
        'detail.line.delete': '删除此行',
        'detail.line.deleting': '正在删除…',
        'detail.line.empty': '（空行）',
        'detail.line.aria': '删除正文第 {line} 行',
        'detail.links': '引用',
        'detail.links.out': '出链',
        'detail.links.back': '反链',
        'detail.links.sameTag': '同标签',
        'detail.links.none': '没有引用或邻居。',
        'detail.actions': '操作',
        'detail.action.edit': '编辑',
        'detail.action.discard': '丢弃',
        'detail.action.restore': '恢复',
        'detail.action.delete': '删除到回收站',
        'detail.action.working': '处理中…',
        'detail.action.error': '操作失败：{error}',
        'detail.action.done': '完成。',
        'detail.action.deleteConfirm': '把 {file} 移到回收站？',
        'detail.action.alwaysOnNoDiscard': '常驻文件不能丢弃，请删除规则行。',
        'detail.edit.heading': '编辑记忆',
        'detail.edit.title': '标题',
        'detail.edit.description': '描述',
        'detail.edit.tags': '标签（逗号分隔）',
        'detail.edit.body': '正文',
        'detail.edit.save': '保存',
        'detail.edit.saving': '正在保存…',
        'detail.edit.cancel': '取消',
        'detail.edit.stale': '这条记忆已在磁盘上变化，已重新加载，请核对后再试。',
        'detail.edit.staleReloaded': '已从磁盘重新加载该文件，草稿仍保留。确认无误后再次保存。',
        'detail.edit.error': '保存失败：{error}',
        'detail.edit.saved': '已保存。',
        'detail.edit.titleRequired': '标题不能为空。',
        'detail.edit.descriptionRequired': '描述不能为空。',
        'detail.edit.tagsRequired': '至少需要一个标签。',
        'graph.loading': '正在加载关系图…',
        'graph.error': '无法加载关系图：{error}',
        'graph.empty': '没有可绘制的记忆。',
        'graph.hint': '点击节点打开对应记忆。实线连接激活记忆，虚线涉及已丢弃记忆。',
        'graph.note.user': '用户视图仅显示用户记忆。',
        'graph.note.project': '项目视图合并显示用户与项目记忆。',
        'graph.isolated': '孤立激活节点：{count}',
        'graph.legend': '图例',
        'graph.legend.tag': '同类边',
        'graph.legend.link': '引用边 [[name]]',
        'graph.legend.supersedes': '替代边',
        'graph.legend.active': '激活（实线）',
        'graph.legend.invalid': '已丢弃（虚线）',
        'graph.nodeAria': '打开记忆 {title}',
        'maint.intro': '整理由你手动触发。结构检查只读；生成提案会调用一次模型；在你勾选并应用前不会改动任何文件。',
        'maint.backupHint': '应用提案前会先把两个根备份到 .backup/<时间戳>-maintenance/。',
        'maint.audit.title': '结构检查',
        'maint.audit.run': '运行结构检查',
        'maint.audit.loading': '正在检查…',
        'maint.audit.error': '结构检查失败：{error}',
        'maint.audit.summary': '{errors} 个错误，{warnings} 个警告',
        'maint.audit.clean': '未发现结构问题。',
        'maint.audit.severity.error': '错误',
        'maint.audit.severity.warn': '警告',
        'maint.plan.title': '整理提案',
        'maint.plan.run': '生成整理提案（调用模型）',
        'maint.plan.loading': '正在生成提案…',
        'maint.plan.error': '生成提案失败：{error}',
        'maint.plan.modelError': '模型提示：{error}',
        'maint.plan.empty': '模型没有返回提案。',
        'maint.plan.count': '{count} 条提案',
        'maint.plan.selectAll': '全选',
        'maint.plan.clearAll': '清空选择',
        'maint.plan.selectAria': '勾选提案 {id}',
        'maint.plan.targets': '目标',
        'maint.plan.rationale': '理由',
        'maint.plan.changes': '变更',
        'maint.plan.changes.none': '未列出字段变更。',
        'maint.plan.apply': '应用所选（{count}）',
        'maint.plan.applying': '正在应用…',
        'maint.plan.applyError': '应用失败：{error}',
        'maint.plan.applyConfirm': '应用所选的 {count} 条提案？应用前会先备份两个根。',
        'maint.plan.noneSelected': '请先至少勾选一条提案。',
        'maint.plan.defaultSelectionHint': '默认只勾选低风险提案（更新、改标签、加链接）；丢弃、删除、合并、迁移作用域需手动勾选后才会应用。',
        'maint.result.title': '应用结果',
        'maint.result.applied': '已应用：{count}',
        'maint.result.skipped': '已跳过：{count}',
        'maint.result.errors': '出错：{count}',
        'maint.result.backups': '备份',
        'maint.result.appliedItem': '{id}（{kind}）已应用',
        'maint.result.skippedItem': '{id}（{kind}）已跳过：{reason}',
        'maint.result.errorItem': '{id}（{kind}）失败：{error}',
        'maint.kind.update': '更新',
        'maint.kind.retag': '改标签',
        'maint.kind.link': '加链接',
        'maint.kind.merge': '合并',
        'maint.kind.discard': '丢弃',
        'maint.kind.delete': '删除',
        'maint.kind.move-scope': '迁移作用域',
        'trash.loading': '正在加载回收站…',
        'trash.error': '无法加载回收站：{error}',
        'trash.empty': '回收站为空。',
        'trash.batch': '批次 {batch}',
        'trash.restore': '恢复',
        'trash.restored': '已恢复 {file}。',
        'trash.emptyBatch': '清空此批',
        'trash.emptyAll': '清空回收站',
        'trash.emptyBatchConfirm': '彻底删除批次 {batch}？',
        'trash.emptyAllConfirm': '彻底删除回收站中的所有批次？',
        'trash.emptied': '回收站已清空。',
        'trash.actionError': '回收站操作失败：{error}',
        'common.none': '—',
        'common.unknown': '未知',
        'common.httpError': '请求失败（HTTP {status}）',
        'common.requestFailed': '请求失败',
      },
    };

    /** Rebound when the plugin applies; components prefer the slot's `t` prop. */
    let translate = (key) => key;

    const cardStyle = {
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 8,
      padding: 16,
      marginBottom: 12,
    };
    const titleStyle = {
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 15,
      fontWeight: 600,
      margin: '0 0 8px',
    };
    const labelStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 };
    const valueStyle = { color: 'var(--dsw-alias-label-primary)', fontSize: 13 };
    const monoStyle = {
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      wordBreak: 'break-all',
    };
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 6,
      padding: '6px 8px',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 13,
      fontFamily: 'inherit',
    };
    const buttonStyle = {
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 6,
      padding: '5px 10px',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 12,
      cursor: 'pointer',
    };
    const primaryButtonStyle = {
      ...buttonStyle,
      background: 'var(--dsw-alias-state-business-primary)',
      color: 'var(--dsw-alias-label-primary-foreground)',
      borderColor: 'var(--dsw-alias-state-business-primary)',
    };
    const dangerButtonStyle = {
      ...buttonStyle,
      color: 'var(--dsw-alias-state-error-primary)',
      borderColor: 'var(--dsw-alias-state-error-primary)',
    };
    const disabledButtonStyle = {
      ...buttonStyle,
      background: 'var(--dsw-alias-bg-layer-3)',
      color: 'var(--dsw-alias-label-tertiary)',
      borderColor: 'var(--dsw-alias-border-l1)',
      cursor: 'not-allowed',
    };
    const errorTextStyle = { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 };
    const noticeTextStyle = { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 };
    const warnTextStyle = { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 };
    const rowStyle = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const badgeStyle = {
      display: 'inline-block',
      padding: '1px 6px',
      borderRadius: 10,
      background: 'var(--dsw-alias-bg-layer-3)',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 11,
    };

    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error);
    }

    function withRoot(path, rootKey) {
      return path + '?root=' + encodeURIComponent(rootKey);
    }

    function truncate(text, max) {
      const value = String(text ?? '');
      if (value.length <= max) return value;
      return value.slice(0, Math.max(0, max - 1)) + '…';
    }

    function formatTime(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
      try {
        return new Date(ms).toLocaleString();
      } catch {
        return '';
      }
    }

    /** Translate an enum value (status/layer/type/scope/kind/severity) with a raw fallback. */
    function enumLabel(tr, prefix, value) {
      const text = String(value ?? '');
      if (text.length === 0) return tr('common.unknown');
      const key = prefix + text;
      const label = tr(key);
      return label === key ? text : label;
    }

    async function requestJson(path, options) {
      const response = await fetch(path, options);
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error(translate('common.httpError', { status: response.status }));
      }
      if (!response.ok) {
        const error = new Error((payload && payload.error) || translate('common.httpError', { status: response.status }));
        error.code = payload && payload.code;
        throw error;
      }
      if (payload && payload.ok === false) {
        const error = new Error(payload.error || translate('common.requestFailed'));
        error.code = payload.code;
        throw error;
      }
      return payload;
    }

    function getJson(path) {
      return requestJson(path, { headers: { accept: 'application/json' } });
    }

    function postJson(path, body) {
      return requestJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    }

    function useTranslator(props) {
      const bound = props && typeof props.t === 'function' ? props.t : null;
      return useCallback((key, params) => (bound !== null ? bound(key, params) : translate(key, params)), [bound]);
    }

    function rootOptionLabel(root, tr) {
      if (root.key === 'user') return tr('root.user');
      if (root.key.startsWith('session:')) return tr('root.session') + ' · ' + String(root.label ?? '');
      return tr('root.project') + ' · ' + String(root.label ?? '');
    }

    function summarizeChanges(changes) {
      const out = [];
      if (!changes || typeof changes !== 'object') return out;
      for (const key of Object.keys(changes)) {
        const value = changes[key];
        let text;
        if (typeof value === 'string') {
          text = value.length > 240 ? value.slice(0, 240) + '…' : value;
        } else {
          try {
            text = JSON.stringify(value);
          } catch {
            text = String(value);
          }
          if (typeof text === 'string' && text.length > 240) text = text.slice(0, 240) + '…';
        }
        out.push(key + ': ' + text);
      }
      return out;
    }

    /** Proposal kinds ticked by default; destructive or scope-changing kinds need an explicit tick. */
    const DEFAULT_SELECTED_KINDS = ['update', 'retag', 'link'];

    function defaultSelection(proposals) {
      const next = {};
      for (const proposal of Array.isArray(proposals) ? proposals : []) {
        if (!proposal || typeof proposal !== 'object') continue;
        if (DEFAULT_SELECTED_KINDS.includes(proposal.kind)) next[String(proposal.id)] = true;
      }
      return next;
    }

    /** Normalize a trash payload to batch objects; ignore raw batch-name strings. */
    function batchEntries(payload) {
      const raw = Array.isArray(payload?.batches)
        ? payload.batches
        : (Array.isArray(payload?.trash) ? payload.trash : []);
      return raw.filter((entry) => entry && typeof entry === 'object' && typeof entry.batch === 'string');
    }

    /** Navigation glyph, drawn with currentColor so both themes work. */
    function MemoryIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 16;
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('rect', { x: 7, y: 3, width: 12, height: 15, rx: 2, opacity: 0.45 }),
        h('rect', { x: 4, y: 6, width: 12, height: 15, rx: 2 }),
        h('line', { x1: 7, y1: 11, x2: 13, y2: 11 }),
        h('line', { x1: 7, y1: 14, x2: 13, y2: 14 }),
        h('line', { x1: 7, y1: 17, x2: 11, y2: 17 }));
    }

    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      render() {
        if (this.state.error !== null) {
          return h('div', { style: { ...cardStyle, ...errorTextStyle } }, translate('page.renderFailed'));
        }
        return this.props.children;
      }
    }

    function MemoryPage(props) {
      const tr = useTranslator(props);
      const [status, setStatus] = useState(null);
      const [statusLoading, setStatusLoading] = useState(true);
      const [statusError, setStatusError] = useState(null);
      const [rootKey, setRootKey] = useState('');
      const [tab, setTab] = useState('list');
      const [refreshNonce, setRefreshNonce] = useState(0);
      const [focusFile, setFocusFile] = useState(null);

      const loadStatus = useCallback(async () => {
        setStatusLoading(true);
        setStatusError(null);
        try {
          const payload = await getJson(API.status);
          setStatus(payload);
          const roots = Array.isArray(payload.roots) ? payload.roots : [];
          setRootKey((current) => {
            if (current && roots.some((item) => item.key === current)) return current;
            const preferred = roots.find((item) => item.key === 'user') ?? roots[0];
            return preferred ? preferred.key : '';
          });
        } catch (cause) {
          setStatusError(errorMessage(cause));
        } finally {
          setStatusLoading(false);
        }
      }, []);

      useEffect(() => {
        void loadStatus();
      }, [loadStatus]);

      const refresh = useCallback(() => {
        setRefreshNonce((value) => value + 1);
        setFocusFile(null);
        void loadStatus();
      }, [loadStatus]);

      const openNode = useCallback((node) => {
        if (!node || typeof node.file !== 'string' || node.file.length === 0) return;
        setTab('list');
        if (node.scope === 'user' && rootKey !== 'user') {
          setRootKey('user');
          setFocusFile({ root: 'user', file: node.file });
          return;
        }
        setFocusFile({ root: rootKey, file: node.file });
      }, [rootKey]);

      const roots = Array.isArray(status?.roots) ? status.roots : [];
      const activeRoot = roots.find((item) => item.key === rootKey) ?? null;

      const header = h('div', { style: cardStyle },
        h('div', { style: titleStyle }, tr('page.title')),
        h('div', { style: { ...labelStyle, marginBottom: 10 } }, tr('page.subtitle')),
        status !== null
          ? h('div', { style: { ...labelStyle, marginBottom: 10 } },
              tr('page.storageRoot') + ': ',
              h('span', { style: monoStyle }, String(status.storageRoot ?? '')))
          : null,
        statusLoading ? h('div', { style: labelStyle }, tr('page.loading')) : null,
        statusError !== null
          ? h('div', { style: rowStyle },
              h('span', { style: errorTextStyle }, tr('page.statusError', { error: statusError })),
              h('button', { type: 'button', style: buttonStyle, onClick: () => { void loadStatus(); } }, tr('page.retry')))
          : null,
        roots.length > 0
          ? h('div', { style: { ...rowStyle, marginTop: 8 } },
              h('span', { style: labelStyle }, tr('page.roots')),
              h('select', {
                value: rootKey,
                'aria-label': tr('page.roots'),
                onChange: (event) => {
                  setRootKey(event.target.value);
                  setFocusFile(null);
                },
                style: { ...inputStyle, width: 'auto', minWidth: 220 },
              }, roots.map((root) => h('option', { key: root.key, value: root.key }, rootOptionLabel(root, tr)))),
              h('button', { type: 'button', style: buttonStyle, onClick: refresh }, tr('page.refresh')))
          : null);

      let body = null;
      if (!(statusError !== null && status === null)) {
        if (!activeRoot) {
          body = h('div', { style: cardStyle }, h('div', { style: labelStyle }, tr('page.noRoots')));
        } else {
          const tabButton = (id, label) => h('button', {
            key: id,
            type: 'button',
            onClick: () => setTab(id),
            style: tab === id ? primaryButtonStyle : buttonStyle,
          }, label);
          const tabs = h('div', { style: { ...rowStyle, marginBottom: 12 } },
            tabButton('list', tr('tab.list')),
            tabButton('graph', tr('tab.graph')),
            tabButton('maintenance', tr('tab.maintenance')),
            tabButton('trash', tr('tab.trash')));
          let panel;
          if (tab === 'graph') {
            panel = h(GraphTab, {
              key: 'graph:' + rootKey + ':' + refreshNonce,
              root: activeRoot,
              tr,
              onOpenNode: openNode,
            });
          } else if (tab === 'maintenance') {
            panel = h(MaintenanceTab, {
              key: 'maint:' + rootKey + ':' + refreshNonce,
              root: activeRoot,
              tr,
            });
          } else if (tab === 'trash') {
            panel = h(TrashTab, {
              key: 'trash:' + rootKey + ':' + refreshNonce,
              root: activeRoot,
              tr,
            });
          } else {
            panel = h(MemoriesTab, {
              key: 'list:' + rootKey + ':' + refreshNonce,
              root: activeRoot,
              tr,
              focusFile: focusFile !== null && focusFile.root === rootKey ? focusFile.file : null,
              onFocusConsumed: () => setFocusFile(null),
              onOpenNode: openNode,
            });
          }
          body = h('div', null, tabs, panel);
        }
      }

      return h('div', { style: { color: 'var(--dsw-alias-label-primary)', fontSize: 13 } }, header, body);
    }

    function MemoriesTab(props) {
      const { root, tr, focusFile, onFocusConsumed, onOpenNode } = props;
      const [files, setFiles] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const [selectedFile, setSelectedFile] = useState(typeof focusFile === 'string' ? focusFile : null);
      const [query, setQuery] = useState('');
      const [scopeFilter, setScopeFilter] = useState('');
      const [statusFilter, setStatusFilter] = useState('');
      const [typeFilter, setTypeFilter] = useState('');
      const [layerFilter, setLayerFilter] = useState('');
      const [tagFilter, setTagFilter] = useState('');

      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const payload = await getJson(withRoot(API.files, root.key));
          setFiles(payload);
        } catch (cause) {
          setError(errorMessage(cause));
        } finally {
          setLoading(false);
        }
      }, [root.key]);

      useEffect(() => {
        void load();
      }, [load]);

      useEffect(() => {
        if (typeof focusFile === 'string' && focusFile.length > 0) {
          setSelectedFile(focusFile);
          if (typeof onFocusConsumed === 'function') onFocusConsumed();
        }
      }, [focusFile, onFocusConsumed]);

      const entries = useMemo(() => (Array.isArray(files?.entries) ? files.entries : []), [files]);
      const allTags = useMemo(() => {
        const set = new Set();
        for (const entry of entries) {
          const tags = Array.isArray(entry.meta?.tags) ? entry.meta.tags : [];
          for (const tag of tags) if (typeof tag === 'string' && tag.length > 0) set.add(tag);
        }
        return [...set].sort();
      }, [entries]);

      const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        const list = entries.filter((entry) => {
          const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
          const scope = entry.scope ?? meta.scope ?? '';
          if (scopeFilter && scope !== scopeFilter) return false;
          if (statusFilter && meta.status !== statusFilter) return false;
          if (typeFilter && meta.type !== typeFilter) return false;
          if (layerFilter && meta.layer !== layerFilter) return false;
          const tags = Array.isArray(meta.tags) ? meta.tags : [];
          if (tagFilter && !tags.includes(tagFilter)) return false;
          if (q.length > 0) {
            const hay = [meta.name, meta.title, meta.description, entry.file, entry.body ?? entry.content ?? '', tags.join(' ')]
              .join('\n')
              .toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        return list.sort((a, b) => {
          const ma = a.meta ?? {};
          const mb = b.meta ?? {};
          if (ma.layer !== mb.layer) return ma.layer === 'always-on' ? -1 : 1;
          if (ma.status !== mb.status) return ma.status === 'active' ? -1 : 1;
          const ua = String(ma.updated ?? '');
          const ub = String(mb.updated ?? '');
          if (ua !== ub) return ua < ub ? 1 : -1;
          return String(a.file).localeCompare(String(b.file));
        });
      }, [entries, query, scopeFilter, statusFilter, typeFilter, layerFilter, tagFilter]);

      const usage = files?.usage;
      const limits = files?.limits;
      const usageScope = files?.scope === 'project' ? 'project' : 'user';
      const alwaysOnLimit = limits?.alwaysOn?.[usageScope] ?? { lines: 0, chars: 0 };
      const mergedIndex = usage && usage.mergedIndex && typeof usage.mergedIndex === 'object'
        ? usage.mergedIndex
        : null;
      const selectStyle = { ...inputStyle, width: 'auto', minWidth: 110 };

      const usageRow = usage && limits
        ? h('div', { style: { ...rowStyle, marginBottom: 8, gap: 14 } },
            h('span', { style: labelStyle }, tr('list.usage.alwaysOn', {
              lines: usage.alwaysOn?.lines ?? 0,
              maxLines: alwaysOnLimit.lines ?? 0,
              chars: usage.alwaysOn?.chars ?? 0,
              maxChars: alwaysOnLimit.chars ?? 0,
            })),
            h('span', { style: labelStyle }, tr('list.usage.index', {
              lines: usage.index?.lines ?? 0,
              maxLines: limits.index?.lines ?? 0,
              chars: usage.index?.chars ?? 0,
              maxChars: limits.index?.chars ?? 0,
            })),
            mergedIndex !== null
              ? h('span', { style: labelStyle }, tr('list.usage.mergedIndex', {
                  lines: mergedIndex.lines ?? 0,
                  maxLines: limits.index?.lines ?? 0,
                  chars: mergedIndex.chars ?? 0,
                  maxChars: limits.index?.chars ?? 0,
                }))
              : null,
            h('span', { style: labelStyle }, tr('list.usage.active', {
              count: usage.activeOnFile ?? 0,
              max: limits.maxActivePerScope ?? 0,
            })))
        : null;

      const allLabel = ': ' + tr('list.filter.all');
      const filtersRow = h('div', { style: { ...rowStyle, marginBottom: 10 } },
        h('input', {
          type: 'search',
          value: query,
          placeholder: tr('list.search'),
          'aria-label': tr('list.search'),
          onChange: (event) => setQuery(event.target.value),
          style: { ...inputStyle, flex: '1 1 220px', minWidth: 160 },
        }),
        h('select', {
          value: scopeFilter,
          'aria-label': tr('list.filter.scope'),
          onChange: (event) => setScopeFilter(event.target.value),
          style: selectStyle,
        },
          h('option', { value: '' }, tr('list.filter.scope') + allLabel),
          h('option', { value: 'user' }, tr('scope.user')),
          h('option', { value: 'project' }, tr('scope.project'))),
        h('select', {
          value: statusFilter,
          'aria-label': tr('list.filter.status'),
          onChange: (event) => setStatusFilter(event.target.value),
          style: selectStyle,
        },
          h('option', { value: '' }, tr('list.filter.status') + allLabel),
          h('option', { value: 'active' }, tr('status.active')),
          h('option', { value: 'invalid' }, tr('status.invalid'))),
        h('select', {
          value: typeFilter,
          'aria-label': tr('list.filter.type'),
          onChange: (event) => setTypeFilter(event.target.value),
          style: selectStyle,
        },
          h('option', { value: '' }, tr('list.filter.type') + allLabel),
          h('option', { value: 'semantic' }, tr('type.semantic')),
          h('option', { value: 'episodic' }, tr('type.episodic')),
          h('option', { value: 'procedural' }, tr('type.procedural'))),
        h('select', {
          value: layerFilter,
          'aria-label': tr('list.filter.layer'),
          onChange: (event) => setLayerFilter(event.target.value),
          style: selectStyle,
        },
          h('option', { value: '' }, tr('list.filter.layer') + allLabel),
          h('option', { value: 'always-on' }, tr('layer.always-on')),
          h('option', { value: 'on-file' }, tr('layer.on-file'))),
        h('select', {
          value: tagFilter,
          'aria-label': tr('list.filter.tag'),
          onChange: (event) => setTagFilter(event.target.value),
          style: selectStyle,
        },
          h('option', { value: '' }, tr('list.filter.tag') + allLabel),
          allTags.map((tag) => h('option', { key: tag, value: tag }, tag))),
        h('button', {
          type: 'button',
          style: buttonStyle,
          onClick: () => {
            setQuery('');
            setScopeFilter('');
            setStatusFilter('');
            setTypeFilter('');
            setLayerFilter('');
            setTagFilter('');
          },
        }, tr('list.filter.clear')));

      let listBody;
      if (loading && files === null) {
        listBody = h('div', { style: labelStyle }, tr('list.loading'));
      } else if (error !== null) {
        listBody = h('div', { style: rowStyle },
          h('span', { style: errorTextStyle }, tr('list.error', { error })),
          h('button', { type: 'button', style: buttonStyle, onClick: () => { void load(); } }, tr('page.retry')));
      } else if (filtered.length === 0) {
        listBody = h('div', { style: labelStyle }, tr('list.empty'));
      } else {
        listBody = h('div', { style: { display: 'grid', gap: 6 } }, filtered.map((entry) => {
          const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
          const selected = selectedFile === entry.file;
          const scope = entry.scope ?? meta.scope ?? '';
          return h('button', {
            key: entry.file,
            type: 'button',
            onClick: () => setSelectedFile(entry.file),
            style: {
              display: 'block',
              width: '100%',
              textAlign: 'left',
              cursor: 'pointer',
              font: 'inherit',
              background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'var(--dsw-alias-bg-layer-1)',
              border: '1px solid ' + (selected ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l1)'),
              borderRadius: 6,
              padding: '8px 10px',
              color: 'var(--dsw-alias-label-primary)',
            },
          },
            h('div', { style: { ...rowStyle, justifyContent: 'space-between' } },
              h('span', { style: { fontWeight: 600, fontSize: 13 } }, String(meta.title ?? meta.name ?? entry.file)),
              h('span', { style: labelStyle }, String(meta.updated ?? ''))),
            h('div', { style: { ...labelStyle, marginTop: 2, wordBreak: 'break-all' } }, String(entry.file)),
            h('div', { style: { ...labelStyle, marginTop: 4 } }, String(meta.description ?? '')),
            h('div', { style: { ...rowStyle, marginTop: 6, gap: 6 } },
              h('span', { style: badgeStyle }, enumLabel(tr, 'status.', meta.status)),
              h('span', { style: badgeStyle }, enumLabel(tr, 'layer.', meta.layer)),
              h('span', { style: badgeStyle }, enumLabel(tr, 'type.', meta.type)),
              h('span', { style: badgeStyle }, enumLabel(tr, 'scope.', scope)),
              (Array.isArray(meta.tags) ? meta.tags : []).map((tag) => h('span', { key: String(tag), style: badgeStyle }, '#' + String(tag)))));
        }));
      }

      return h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
          gap: 12,
          alignItems: 'start',
        },
      },
        h('div', { style: { ...cardStyle, marginBottom: 0 } },
          usageRow,
          filtersRow,
          h('div', { style: { ...labelStyle, marginBottom: 8 } }, tr('list.count', { shown: filtered.length, total: entries.length })),
          listBody),
        h('div', { style: { ...cardStyle, marginBottom: 0 } },
          selectedFile !== null
            ? h(DetailPanel, {
                key: root.key + ':' + selectedFile,
                root,
                file: selectedFile,
                tr,
                onChanged: () => { void load(); },
                onDeleted: () => {
                  setSelectedFile(null);
                  void load();
                },
                onOpenNode,
              })
            : h('div', { style: labelStyle }, tr('list.selectHint'))));
    }

    function DetailPanel(props) {
      const { root, file, tr, onChanged, onDeleted, onOpenNode } = props;
      const [detail, setDetail] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(null);
      const [notice, setNotice] = useState(null);
      const [actionError, setActionError] = useState(null);
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState({ title: '', description: '', tags: '', body: '' });
      const [editError, setEditError] = useState(null);
      const [stale, setStale] = useState(false);

      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const payload = await getJson(withRoot(API.file, root.key) + '&file=' + encodeURIComponent(file));
          setDetail(payload);
        } catch (cause) {
          setError(errorMessage(cause));
        } finally {
          setLoading(false);
        }
      }, [root.key, file]);

      useEffect(() => {
        void load();
      }, [load]);

      const beginEdit = () => {
        if (detail === null) return;
        const meta = detail.meta ?? {};
        setDraft({
          title: String(meta.title ?? ''),
          description: String(meta.description ?? ''),
          tags: Array.isArray(meta.tags) ? meta.tags.join(', ') : '',
          body: String(detail.body ?? ''),
        });
        setEditError(null);
        setStale(false);
        setEditing(true);
      };

      const saveEdit = async () => {
        if (detail === null || busy !== null) return;
        const title = draft.title.trim();
        const description = draft.description.trim();
        const tags = draft.tags.split(/[\s,]+/).map((tag) => tag.trim()).filter((tag) => tag.length > 0);
        if (title.length === 0) {
          setEditError(tr('detail.edit.titleRequired'));
          return;
        }
        if (description.length === 0) {
          setEditError(tr('detail.edit.descriptionRequired'));
          return;
        }
        if (tags.length === 0) {
          setEditError(tr('detail.edit.tagsRequired'));
          return;
        }
        setBusy('save');
        setEditError(null);
        setNotice(null);
        try {
          await postJson(API.update, {
            root: root.key,
            file,
            expectedRevision: detail.revision,
            title,
            description,
            tags,
            body: draft.body,
          });
          setEditing(false);
          setStale(false);
          setNotice(tr('detail.edit.saved'));
          await load();
          if (typeof onChanged === 'function') onChanged();
        } catch (cause) {
          if (cause && cause.code === 'MEMORY_STALE') {
            setStale(true);
            setEditError(tr('detail.edit.stale'));
            await load();
          } else {
            setEditError(tr('detail.edit.error', { error: errorMessage(cause) }));
          }
        } finally {
          setBusy(null);
        }
      };

      const deleteLine = async (lineIndex) => {
        if (detail === null || busy !== null) return;
        setBusy('line-' + lineIndex);
        setNotice(null);
        setActionError(null);
        try {
          await postJson(API.lineDelete, {
            root: root.key,
            file,
            line: lineIndex,
            expectedRevision: detail.revision,
          });
          setNotice(tr('detail.action.done'));
          await load();
          if (typeof onChanged === 'function') onChanged();
        } catch (cause) {
          if (cause && cause.code === 'MEMORY_STALE') {
            setActionError(tr('detail.edit.stale'));
            await load();
          } else {
            setActionError(tr('detail.action.error', { error: errorMessage(cause) }));
          }
        } finally {
          setBusy(null);
        }
      };

      const mutate = async (label, path) => {
        if (detail === null || busy !== null) return;
        setBusy(label);
        setNotice(null);
        setActionError(null);
        try {
          await postJson(path, { root: root.key, file, expectedRevision: detail.revision });
          await load();
          if (typeof onChanged === 'function') onChanged();
        } catch (cause) {
          if (cause && cause.code === 'MEMORY_STALE') {
            setActionError(tr('detail.edit.stale'));
            await load();
          } else {
            setActionError(tr('detail.action.error', { error: errorMessage(cause) }));
          }
        } finally {
          setBusy(null);
        }
      };

      const deleteToTrash = async () => {
        if (detail === null || busy !== null) return;
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(tr('detail.action.deleteConfirm', { file }))) return;
        }
        setBusy('delete');
        setNotice(null);
        setActionError(null);
        try {
          await postJson(API.deleteFile, { root: root.key, file });
          if (typeof onDeleted === 'function') onDeleted();
        } catch (cause) {
          setActionError(tr('detail.action.error', { error: errorMessage(cause) }));
        } finally {
          setBusy(null);
        }
      };

      if (loading && detail === null) {
        return h('div', { style: labelStyle }, tr('detail.loading'));
      }
      if (error !== null && detail === null) {
        return h('div', null,
          h('div', { style: errorTextStyle }, tr('detail.error', { error })),
          h('button', { type: 'button', style: { ...buttonStyle, marginTop: 8 }, onClick: () => { void load(); } }, tr('page.retry')));
      }
      if (detail === null) return null;

      const meta = detail.meta && typeof detail.meta === 'object' ? detail.meta : {};
      const isAlwaysOn = file === 'always-on.md';
      const status = String(meta.status ?? '');
      const bodyLines = Array.isArray(detail.bodyLines) ? detail.bodyLines : [];
      const errors = Array.isArray(detail.errors) ? detail.errors : [];
      const neighbors = detail.neighbors && typeof detail.neighbors === 'object' ? detail.neighbors : {};

      const metaRow = (label, value) => h('div', {
        key: label,
        style: { display: 'grid', gridTemplateColumns: '110px 1fr', gap: 8, padding: '3px 0' },
      },
        h('span', { style: labelStyle }, label),
        h('span', { style: { ...valueStyle, wordBreak: 'break-word' } }, value));

      const metaRows = [
        metaRow(tr('detail.name'), String(meta.name ?? tr('common.none'))),
        metaRow(tr('detail.file'), String(detail.file ?? file)),
        metaRow(tr('detail.title'), String(meta.title ?? '')),
        metaRow(tr('detail.description'), String(meta.description ?? '')),
        metaRow(tr('detail.tags'), Array.isArray(meta.tags) ? meta.tags.map((tag) => '#' + String(tag)).join(' ') : tr('common.none')),
        metaRow(tr('detail.type'), enumLabel(tr, 'type.', meta.type)),
        metaRow(tr('detail.layer'), enumLabel(tr, 'layer.', meta.layer)),
        metaRow(tr('detail.scope'), enumLabel(tr, 'scope.', meta.scope ?? detail.scope)),
        metaRow(tr('detail.status'), enumLabel(tr, 'status.', meta.status)),
        metaRow(tr('detail.created'), String(meta.created ?? '')),
        metaRow(tr('detail.updated'), String(meta.updated ?? '')),
        metaRow(tr('detail.revision'), String(detail.revision ?? '')),
      ];
      if (typeof meta.source === 'string' && meta.source.length > 0) {
        metaRows.push(metaRow(tr('detail.source'), meta.source));
      }
      if (typeof meta.supersedes === 'string' && meta.supersedes.length > 0) {
        metaRows.push(metaRow(tr('detail.supersedes'), meta.supersedes));
      }

      const bodySection = h('div', { style: { marginTop: 12 } },
        h('div', { style: { ...rowStyle, justifyContent: 'space-between', marginBottom: 6 } },
          h('span', { style: titleStyle }, tr('detail.body')),
          h('button', { type: 'button', style: buttonStyle, onClick: () => { void load(); } }, tr('detail.refresh'))),
        isAlwaysOn ? h('div', { style: { ...labelStyle, marginBottom: 6 } }, tr('detail.body.alwaysOnHint')) : null,
        bodyLines.length === 0
          ? h('div', { style: labelStyle }, tr('detail.body.empty'))
          : h('div', { style: { display: 'grid', gap: 2 } }, bodyLines.map((line) => {
              const lineIndex = typeof line.index === 'number' ? line.index : 0;
              const lineBusy = busy === 'line-' + lineIndex;
              const text = typeof line.text === 'string' ? line.text : '';
              return h('div', {
                key: lineIndex,
                style: {
                  display: 'grid',
                  gridTemplateColumns: '32px 1fr auto',
                  gap: 8,
                  alignItems: 'start',
                  padding: '4px 6px',
                  borderRadius: 4,
                  background: lineIndex % 2 === 0 ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                },
              },
                h('span', { style: { ...labelStyle, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, String(lineIndex + 1)),
                h('span', {
                  style: {
                    ...valueStyle,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                    fontSize: 12,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                  },
                }, text.length > 0 ? text : tr('detail.line.empty')),
                h('button', {
                  type: 'button',
                  disabled: busy !== null,
                  'aria-label': tr('detail.line.aria', { line: lineIndex + 1 }),
                  onClick: () => { void deleteLine(lineIndex); },
                  style: busy !== null ? disabledButtonStyle : dangerButtonStyle,
                }, lineBusy ? tr('detail.line.deleting') : tr('detail.line.delete')));
            })));

      const neighborList = (title, pointers) => {
        const list = Array.isArray(pointers) ? pointers : [];
        if (list.length === 0) return null;
        return h('div', { style: { marginTop: 6 } },
          h('div', { style: labelStyle }, title),
          h('div', { style: { display: 'grid', gap: 2, marginTop: 2 } }, list.map((pointer) => h('button', {
            key: String(pointer.id ?? pointer.file),
            type: 'button',
            onClick: () => { if (typeof onOpenNode === 'function') onOpenNode(pointer); },
            style: { ...buttonStyle, textAlign: 'left', width: '100%' },
          }, String(pointer.title ?? pointer.name ?? pointer.file) + ' · ' + String(pointer.file) + ' (' + enumLabel(tr, 'status.', pointer.status) + ')'))));
      };

      const outLinks = Array.isArray(neighbors.outLinks) ? neighbors.outLinks : (Array.isArray(detail.links) ? detail.links : []);
      const backlinks = Array.isArray(neighbors.backlinks) ? neighbors.backlinks : (Array.isArray(detail.backlinks) ? detail.backlinks : []);
      const sameTag = Array.isArray(neighbors.sameTag) ? neighbors.sameTag : [];
      const hasNeighbors = outLinks.length + backlinks.length + sameTag.length > 0;

      const linksSection = h('div', { style: { marginTop: 12 } },
        h('div', { style: titleStyle }, tr('detail.links')),
        hasNeighbors
          ? h('div', null,
              neighborList(tr('detail.links.out'), outLinks),
              neighborList(tr('detail.links.back'), backlinks),
              neighborList(tr('detail.links.sameTag'), sameTag))
          : h('div', { style: labelStyle }, tr('detail.links.none')));

      const actions = h('div', { style: { marginTop: 12 } },
        h('div', { style: titleStyle }, tr('detail.actions')),
        h('div', { style: rowStyle },
          h('button', {
            type: 'button',
            style: buttonStyle,
            disabled: busy !== null,
            onClick: beginEdit,
          }, tr('detail.action.edit')),
          status === 'active' && !isAlwaysOn
            ? h('button', {
                type: 'button',
                style: dangerButtonStyle,
                disabled: busy !== null,
                onClick: () => { void mutate('discard', API.discard); },
              }, busy === 'discard' ? tr('detail.action.working') : tr('detail.action.discard'))
            : null,
          status === 'invalid'
            ? h('button', {
                type: 'button',
                style: buttonStyle,
                disabled: busy !== null,
                onClick: () => { void mutate('restore', API.restore); },
              }, busy === 'restore' ? tr('detail.action.working') : tr('detail.action.restore'))
            : null,
          h('button', {
            type: 'button',
            style: dangerButtonStyle,
            disabled: busy !== null,
            onClick: () => { void deleteToTrash(); },
          }, busy === 'delete' ? tr('detail.action.working') : tr('detail.action.delete'))),
        isAlwaysOn && status === 'active'
          ? h('div', { style: { ...labelStyle, marginTop: 6 } }, tr('detail.action.alwaysOnNoDiscard'))
          : null);

      const editForm = editing
        ? h('div', {
            style: {
              marginTop: 12,
              padding: 10,
              borderRadius: 6,
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l1)',
            },
          },
            h('div', { style: titleStyle }, tr('detail.edit.heading')),
            h('div', { style: labelStyle }, tr('detail.edit.title')),
            h('input', {
              type: 'text',
              value: draft.title,
              onChange: (event) => setDraft({ ...draft, title: event.target.value }),
              style: { ...inputStyle, marginBottom: 8 },
            }),
            h('div', { style: labelStyle }, tr('detail.edit.description')),
            h('input', {
              type: 'text',
              value: draft.description,
              onChange: (event) => setDraft({ ...draft, description: event.target.value }),
              style: { ...inputStyle, marginBottom: 8 },
            }),
            h('div', { style: labelStyle }, tr('detail.edit.tags')),
            h('input', {
              type: 'text',
              value: draft.tags,
              onChange: (event) => setDraft({ ...draft, tags: event.target.value }),
              style: { ...inputStyle, marginBottom: 8 },
            }),
            h('div', { style: labelStyle }, tr('detail.edit.body')),
            h('textarea', {
              value: draft.body,
              rows: 10,
              onChange: (event) => setDraft({ ...draft, body: event.target.value }),
              style: {
                ...inputStyle,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                resize: 'vertical',
              },
            }),
            editError !== null ? h('div', { style: { ...errorTextStyle, marginTop: 6 } }, editError) : null,
            stale ? h('div', { style: { ...warnTextStyle, marginTop: 6 } }, tr('detail.edit.staleReloaded')) : null,
            h('div', { style: { ...rowStyle, marginTop: 8 } },
              h('button', {
                type: 'button',
                disabled: busy !== null,
                onClick: () => { void saveEdit(); },
                style: busy !== null ? disabledButtonStyle : primaryButtonStyle,
              }, busy === 'save' ? tr('detail.edit.saving') : tr('detail.edit.save')),
              h('button', {
                type: 'button',
                disabled: busy !== null,
                onClick: () => {
                  setEditing(false);
                  setEditError(null);
                  setStale(false);
                },
                style: buttonStyle,
              }, tr('detail.edit.cancel'))))
        : null;

      return h('div', null,
        h('div', { style: { ...rowStyle, justifyContent: 'space-between' } },
          h('div', { style: titleStyle }, String(meta.title ?? file)),
          h('span', { style: labelStyle }, String(file))),
        status === 'invalid'
          ? h('div', { style: { ...warnTextStyle, marginBottom: 8 } }, tr('detail.invalidBanner'))
          : null,
        errors.length > 0
          ? h('div', { style: { ...errorTextStyle, marginBottom: 8 } }, tr('detail.formatErrors', { errors: errors.join('; ') }))
          : null,
        notice !== null ? h('div', { style: { ...noticeTextStyle, marginBottom: 8 } }, notice) : null,
        actionError !== null ? h('div', { style: { ...errorTextStyle, marginBottom: 8 } }, actionError) : null,
        h('div', null, metaRows),
        editForm,
        actions,
        bodySection,
        linksSection);
    }

    function GraphTab(props) {
      const { root, tr, onOpenNode } = props;
      const [graph, setGraph] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);

      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const payload = await getJson(withRoot(API.graph, root.key));
          setGraph(payload.graph && typeof payload.graph === 'object'
            ? payload.graph
            : { nodes: [], edges: [], isolated: [] });
        } catch (cause) {
          setError(errorMessage(cause));
        } finally {
          setLoading(false);
        }
      }, [root.key]);

      useEffect(() => {
        void load();
      }, [load]);

      const layout = useMemo(() => {
        const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
        const edges = Array.isArray(graph?.edges) ? graph.edges : [];
        const width = 720;
        const height = 480;
        const cx = width / 2;
        const cy = height / 2;
        const rx = 280;
        const ry = 180;
        const ordered = [...nodes].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const count = ordered.length;
        const positions = new Map();
        ordered.forEach((node, index) => {
          const angle = count === 1 ? -Math.PI / 2 : (-Math.PI / 2 + (2 * Math.PI * index) / count);
          positions.set(node.id, {
            x: count === 1 ? cx : cx + rx * Math.cos(angle),
            y: count === 1 ? cy : cy + ry * Math.sin(angle),
          });
        });
        return { nodes: ordered, edges, positions, width, height };
      }, [graph]);

      if (error !== null) {
        return h('div', { style: cardStyle },
          h('div', { style: errorTextStyle }, tr('graph.error', { error })),
          h('button', { type: 'button', style: { ...buttonStyle, marginTop: 8 }, onClick: () => { void load(); } }, tr('page.retry')));
      }
      if (loading && graph === null) {
        return h('div', { style: cardStyle }, h('div', { style: labelStyle }, tr('graph.loading')));
      }

      const { nodes, edges, positions, width, height } = layout;
      const nodeRadius = 18;
      const nodeById = new Map(nodes.map((node) => [node.id, node]));
      const edgeEls = [];

      edges.forEach((edge, index) => {
        const from = positions.get(edge.source);
        const to = positions.get(edge.target);
        if (!from || !to) return;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const sourceNode = nodeById.get(edge.source);
        const targetNode = nodeById.get(edge.target);
        const dashed = (sourceNode && sourceNode.status !== 'active') || (targetNode && targetNode.status !== 'active');
        let stroke = 'var(--dsw-alias-border-l3)';
        let widthPx = 1.2;
        if (edge.kind === 'link') {
          stroke = 'var(--dsw-alias-state-business-primary)';
          widthPx = 1.5;
        } else if (edge.kind === 'supersedes') {
          stroke = 'var(--dsw-alias-state-warn-primary)';
          widthPx = 1.5;
        }
        const directed = edge.kind === 'link' || edge.kind === 'supersedes';
        const sx = from.x + ux * (nodeRadius + 2);
        const sy = from.y + uy * (nodeRadius + 2);
        const tx = to.x - ux * (nodeRadius + (directed ? 3 : 2));
        const ty = to.y - uy * (nodeRadius + (directed ? 3 : 2));
        edgeEls.push(h('line', {
          key: 'edge-' + index,
          x1: sx,
          y1: sy,
          x2: tx,
          y2: ty,
          style: { stroke, strokeWidth: widthPx, strokeDasharray: dashed ? '4 4' : undefined },
        }));
        if (directed) {
          const perpX = -uy;
          const perpY = ux;
          const tipX = to.x - ux * (nodeRadius + 1);
          const tipY = to.y - uy * (nodeRadius + 1);
          const baseX = tipX - ux * 9;
          const baseY = tipY - uy * 9;
          edgeEls.push(h('polygon', {
            key: 'arrow-' + index,
            points: [
              tipX + ',' + tipY,
              (baseX + perpX * 4) + ',' + (baseY + perpY * 4),
              (baseX - perpX * 4) + ',' + (baseY - perpY * 4),
            ].join(' '),
            style: { fill: stroke, opacity: dashed ? 0.6 : 1 },
          }));
        }
      });

      const nodeEls = nodes.map((node) => {
        const pos = positions.get(node.id);
        if (!pos) return null;
        const active = node.status === 'active';
        const name = String(node.title || node.name || node.file);
        const open = () => { if (typeof onOpenNode === 'function') onOpenNode(node); };
        return h('g', {
          key: node.id,
          onClick: open,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              open();
            }
          },
          role: 'button',
          tabIndex: 0,
          'aria-label': tr('graph.nodeAria', { title: name }),
          style: { cursor: 'pointer' },
        },
          h('title', null, name + ' · ' + String(node.file) + ' · ' + enumLabel(tr, 'status.', node.status)),
          h('circle', {
            cx: pos.x,
            cy: pos.y,
            r: nodeRadius,
            style: {
              fill: active ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-bg-layer-3)',
              stroke: active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-tertiary)',
              strokeWidth: active ? 2 : 1.5,
              strokeDasharray: active ? undefined : '4 3',
            },
          }),
          h('text', {
            x: pos.x,
            y: pos.y + nodeRadius + 12,
            textAnchor: 'middle',
            style: { fill: 'var(--dsw-alias-label-secondary)', fontSize: 10 },
          }, truncate(name, 18)));
      });

      const legendRow = (lineStyle, label) => h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 14 },
      },
        h('span', { style: { display: 'inline-block', width: 24, height: 0, ...lineStyle } }),
        h('span', { style: labelStyle }, label));

      const legend = h('div', { style: { ...rowStyle, marginTop: 10 } },
        h('span', { style: { ...labelStyle, marginRight: 6 } }, tr('graph.legend')),
        legendRow({ borderTop: '2px solid var(--dsw-alias-border-l3)' }, tr('graph.legend.tag')),
        legendRow({ borderTop: '2px solid var(--dsw-alias-state-business-primary)' }, tr('graph.legend.link')),
        legendRow({ borderTop: '2px solid var(--dsw-alias-state-warn-primary)' }, tr('graph.legend.supersedes')),
        legendRow({ borderTop: '2px solid var(--dsw-alias-state-business-primary)' }, tr('graph.legend.active')),
        legendRow({ borderTop: '2px dashed var(--dsw-alias-label-tertiary)' }, tr('graph.legend.invalid')));

      return h('div', { style: cardStyle },
        h('div', { style: titleStyle }, tr('tab.graph')),
        h('div', { style: { ...labelStyle, marginBottom: 8 } }, root.key === 'user' ? tr('graph.note.user') : tr('graph.note.project')),
        graph !== null
          ? (nodes.length === 0
              ? h('div', { style: labelStyle }, tr('graph.empty'))
              : h('div', null,
                  h('svg', {
                    viewBox: '0 0 ' + width + ' ' + height,
                    role: 'img',
                    'aria-label': tr('tab.graph'),
                    style: {
                      display: 'block',
                      width: '100%',
                      height: 'auto',
                      maxWidth: width,
                      background: 'var(--dsw-alias-bg-base)',
                      borderRadius: 6,
                      border: '1px solid var(--dsw-alias-border-l1)',
                    },
                  },
                    h('g', null, edgeEls),
                    h('g', null, nodeEls)),
                  h('div', { style: { ...labelStyle, marginTop: 8 } }, tr('graph.hint')),
                  Array.isArray(graph.isolated) && graph.isolated.length > 0
                    ? h('div', { style: { ...warnTextStyle, marginTop: 6 } }, tr('graph.isolated', { count: graph.isolated.length }))
                    : null,
                  legend))
          : null);
    }

    function MaintenanceTab(props) {
      const { root, tr } = props;
      const [audit, setAudit] = useState(null);
      const [auditLoading, setAuditLoading] = useState(false);
      const [auditError, setAuditError] = useState(null);
      const [plan, setPlan] = useState(null);
      const [planLoading, setPlanLoading] = useState(false);
      const [planError, setPlanError] = useState(null);
      const [selected, setSelected] = useState({});
      const [applying, setApplying] = useState(false);
      const [applyError, setApplyError] = useState(null);
      const [applyResult, setApplyResult] = useState(null);

      const runAudit = useCallback(async () => {
        setAuditLoading(true);
        setAuditError(null);
        try {
          const payload = await getJson(withRoot(API.audit, root.key));
          setAudit({
            issues: Array.isArray(payload.issues) ? payload.issues : [],
            counts: payload.counts ?? { errors: 0, warnings: 0 },
          });
        } catch (cause) {
          setAuditError(errorMessage(cause));
        } finally {
          setAuditLoading(false);
        }
      }, [root.key]);

      useEffect(() => {
        void runAudit();
      }, [runAudit]);

      const generatePlan = useCallback(async () => {
        setPlanLoading(true);
        setPlanError(null);
        setApplyResult(null);
        setApplyError(null);
        try {
          const payload = await postJson(API.maintenancePlan, { root: root.key });
          const proposals = Array.isArray(payload.proposals) ? payload.proposals : [];
          setPlan({ planId: payload.planId, proposals, modelError: payload.modelError ?? null });
          if (payload.audit && typeof payload.audit === 'object') {
            setAudit({
              issues: Array.isArray(payload.audit.issues) ? payload.audit.issues : [],
              counts: payload.audit.counts ?? { errors: 0, warnings: 0 },
            });
          }
          const next = defaultSelection(proposals);
          setSelected(next);
        } catch (cause) {
          setPlanError(errorMessage(cause));
        } finally {
          setPlanLoading(false);
        }
      }, [root.key]);

      const applySelected = useCallback(async () => {
        if (plan === null || applying) return;
        const ids = (Array.isArray(plan.proposals) ? plan.proposals : [])
          .filter((proposal) => selected[String(proposal.id)] === true)
          .map((proposal) => String(proposal.id));
        if (ids.length === 0) {
          setApplyError(tr('maint.plan.noneSelected'));
          return;
        }
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(tr('maint.plan.applyConfirm', { count: ids.length }))) return;
        }
        setApplying(true);
        setApplyError(null);
        try {
          const payload = await postJson(API.maintenanceApply, {
            root: root.key,
            planId: plan.planId,
            proposalIds: ids,
          });
          setApplyResult(payload);
          setPlan(null);
          setSelected({});
          await runAudit();
        } catch (cause) {
          setApplyError(errorMessage(cause));
        } finally {
          setApplying(false);
        }
      }, [plan, selected, applying, root.key, tr, runAudit]);

      const counts = audit?.counts ?? { errors: 0, warnings: 0 };
      const issues = Array.isArray(audit?.issues) ? audit.issues : [];

      const auditSection = h('div', { style: cardStyle },
        h('div', { style: rowStyle },
          h('div', { style: { ...titleStyle, margin: 0, marginRight: 'auto' } }, tr('maint.audit.title')),
          h('button', {
            type: 'button',
            style: auditLoading ? disabledButtonStyle : buttonStyle,
            disabled: auditLoading,
            onClick: () => { void runAudit(); },
          }, auditLoading ? tr('maint.audit.loading') : tr('maint.audit.run'))),
        auditError !== null
          ? h('div', { style: { ...errorTextStyle, marginTop: 8 } }, tr('maint.audit.error', { error: auditError }))
          : null,
        audit !== null
          ? h('div', { style: { marginTop: 8 } },
              h('div', { style: { ...labelStyle, marginBottom: 6 } }, tr('maint.audit.summary', {
                errors: counts.errors ?? 0,
                warnings: counts.warnings ?? 0,
              })),
              issues.length === 0
                ? h('div', { style: noticeTextStyle }, tr('maint.audit.clean'))
                : h('div', { style: { display: 'grid', gap: 4 } }, issues.map((issue, index) => h('div', {
                    key: index,
                    style: {
                      padding: '6px 8px',
                      borderRadius: 4,
                      background: 'var(--dsw-alias-bg-layer-2)',
                      borderLeft: '3px solid ' + (issue.severity === 'error'
                        ? 'var(--dsw-alias-state-error-primary)'
                        : 'var(--dsw-alias-state-warn-primary)'),
                    },
                  },
                    h('div', { style: { ...rowStyle, gap: 6 } },
                      h('span', { style: badgeStyle }, enumLabel(tr, 'maint.audit.severity.', issue.severity)),
                      h('span', { style: monoStyle }, String(issue.code ?? '')),
                      h('span', { style: labelStyle }, enumLabel(tr, 'scope.', issue.scope)),
                      typeof issue.file === 'string' && issue.file.length > 0
                        ? h('span', { style: labelStyle }, issue.file)
                        : null),
                    h('div', { style: { ...valueStyle, marginTop: 2 } }, String(issue.message ?? ''))))))
          : null);

      const proposals = Array.isArray(plan?.proposals) ? plan.proposals : [];
      const selectedCount = proposals.filter((proposal) => selected[String(proposal.id)] === true).length;

      const planSection = h('div', { style: cardStyle },
        h('div', { style: titleStyle }, tr('maint.plan.title')),
        h('div', { style: { ...labelStyle, marginBottom: 8 } }, tr('maint.intro')),
        h('div', { style: { ...labelStyle, marginBottom: 8 } }, tr('maint.backupHint')),
        h('div', { style: rowStyle },
          h('button', {
            type: 'button',
            style: planLoading ? disabledButtonStyle : primaryButtonStyle,
            disabled: planLoading,
            onClick: () => { void generatePlan(); },
          }, planLoading ? tr('maint.plan.loading') : tr('maint.plan.run'))),
        planError !== null
          ? h('div', { style: { ...errorTextStyle, marginTop: 8 } }, tr('maint.plan.error', { error: planError }))
          : null,
        plan !== null
          ? h('div', { style: { marginTop: 12 } },
              plan.modelError !== null && plan.modelError !== undefined
                ? h('div', { style: { ...warnTextStyle, marginBottom: 8 } }, tr('maint.plan.modelError', { error: String(plan.modelError) }))
                : null,
              proposals.length === 0
                ? h('div', { style: labelStyle }, tr('maint.plan.empty'))
                : h('div', null,
                    h('div', { style: { ...rowStyle, marginBottom: 8 } },
                      h('span', { style: { ...labelStyle, marginRight: 'auto' } }, tr('maint.plan.count', { count: proposals.length })),
                      h('button', {
                        type: 'button',
                        style: buttonStyle,
                        onClick: () => {
                          const next = {};
                          for (const proposal of proposals) next[String(proposal.id)] = true;
                          setSelected(next);
                        },
                      }, tr('maint.plan.selectAll')),
                      h('button', { type: 'button', style: buttonStyle, onClick: () => setSelected({}) }, tr('maint.plan.clearAll'))),
                    h('div', { style: { ...labelStyle, marginBottom: 8 } }, tr('maint.plan.defaultSelectionHint')),
                    h('div', { style: { display: 'grid', gap: 8 } }, proposals.map((proposal) => {
                      const id = String(proposal.id);
                      const checked = selected[id] === true;
                      const targets = Array.isArray(proposal.targets) ? proposal.targets : [];
                      const changes = proposal.changes && typeof proposal.changes === 'object' ? proposal.changes : {};
                      const changeLines = summarizeChanges(changes);
                      return h('label', {
                        key: id,
                        style: {
                          display: 'block',
                          padding: 10,
                          borderRadius: 6,
                          background: 'var(--dsw-alias-bg-layer-2)',
                          border: '1px solid ' + (checked ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l1)'),
                        },
                      },
                        h('div', { style: rowStyle },
                          h('input', {
                            type: 'checkbox',
                            checked,
                            'aria-label': tr('maint.plan.selectAria', { id }),
                            onChange: (event) => setSelected({ ...selected, [id]: event.target.checked }),
                          }),
                          h('span', { style: badgeStyle }, enumLabel(tr, 'maint.kind.', proposal.kind)),
                          h('span', { style: { ...monoStyle, fontWeight: 600 } }, id),
                          h('span', { style: labelStyle }, enumLabel(tr, 'scope.', proposal.scope))),
                        h('div', { style: { ...labelStyle, marginTop: 6 } }, tr('maint.plan.targets')),
                        targets.length === 0
                          ? h('div', { style: valueStyle }, tr('common.none'))
                          : h('div', { style: { display: 'grid', gap: 2 } }, targets.map((target, index) => h('div', { key: index, style: monoStyle },
                              enumLabel(tr, 'scope.', target.scope) + ' · ' + String(target.file)
                              + (typeof target.revision === 'string' && target.revision.length > 0
                                ? ' @ ' + target.revision.slice(0, 12)
                                : '')))),
                        proposal.rationale
                          ? h('div', { style: { marginTop: 6 } },
                              h('div', { style: labelStyle }, tr('maint.plan.rationale')),
                              h('div', { style: valueStyle }, String(proposal.rationale)))
                          : null,
                        h('div', { style: { marginTop: 6 } },
                          h('div', { style: labelStyle }, tr('maint.plan.changes')),
                          changeLines.length === 0
                            ? h('div', { style: valueStyle }, tr('maint.plan.changes.none'))
                            : h('div', { style: { display: 'grid', gap: 2 } }, changeLines.map((line, index) => h('div', {
                                key: index,
                                style: { ...monoStyle, whiteSpace: 'pre-wrap' },
                              }, line)))));
                    })),
                    h('div', { style: { ...rowStyle, marginTop: 10 } },
                      h('button', {
                        type: 'button',
                        style: applying || selectedCount === 0 ? disabledButtonStyle : primaryButtonStyle,
                        disabled: applying || selectedCount === 0,
                        onClick: () => { void applySelected(); },
                      }, applying ? tr('maint.plan.applying') : tr('maint.plan.apply', { count: selectedCount })),
                      selectedCount === 0
                        ? h('span', { style: labelStyle }, tr('maint.plan.noneSelected'))
                        : null),
                    applyError !== null
                      ? h('div', { style: { ...errorTextStyle, marginTop: 8 } }, tr('maint.plan.applyError', { error: applyError }))
                      : null))
          : null);

      const resultSection = applyResult !== null
        ? h('div', { style: cardStyle },
            h('div', { style: titleStyle }, tr('maint.result.title')),
            h('div', { style: rowStyle },
              h('span', { style: badgeStyle }, tr('maint.result.applied', { count: (applyResult.applied ?? []).length })),
              h('span', { style: badgeStyle }, tr('maint.result.skipped', { count: (applyResult.skipped ?? []).length })),
              h('span', { style: badgeStyle }, tr('maint.result.errors', { count: (applyResult.errors ?? []).length }))),
            (applyResult.applied ?? []).length > 0
              ? h('div', { style: { marginTop: 8, display: 'grid', gap: 2 } }, (applyResult.applied ?? []).map((item, index) => h('div', { key: index, style: valueStyle },
                  tr('maint.result.appliedItem', { id: String(item.id ?? ''), kind: enumLabel(tr, 'maint.kind.', item.kind) }))))
              : null,
            (applyResult.skipped ?? []).length > 0
              ? h('div', { style: { marginTop: 8, display: 'grid', gap: 2 } }, (applyResult.skipped ?? []).map((item, index) => h('div', { key: index, style: warnTextStyle },
                  tr('maint.result.skippedItem', {
                    id: String(item.id ?? ''),
                    kind: enumLabel(tr, 'maint.kind.', item.kind),
                    reason: String(item.reason ?? ''),
                  }))))
              : null,
            (applyResult.errors ?? []).length > 0
              ? h('div', { style: { marginTop: 8, display: 'grid', gap: 2 } }, (applyResult.errors ?? []).map((item, index) => h('div', { key: index, style: errorTextStyle },
                  tr('maint.result.errorItem', {
                    id: String(item.id ?? ''),
                    kind: enumLabel(tr, 'maint.kind.', item.kind),
                    error: String(item.error ?? ''),
                  }))))
              : null,
            Array.isArray(applyResult.backups) && applyResult.backups.length > 0
              ? h('div', { style: { marginTop: 8 } },
                  h('div', { style: labelStyle }, tr('maint.result.backups')),
                  h('div', { style: { display: 'grid', gap: 2, marginTop: 2 } }, applyResult.backups.map((backup, index) => h('div', { key: index, style: monoStyle },
                      enumLabel(tr, 'scope.', backup.scope) + ' · ' + String(backup.dir ?? '')))))
              : null)
        : null;

      return h('div', null, auditSection, planSection, resultSection);
    }

    function TrashTab(props) {
      const { root, tr } = props;
      const [trash, setTrash] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(null);
      const [actionError, setActionError] = useState(null);
      const [notice, setNotice] = useState(null);

      const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
          const payload = await getJson(withRoot(API.trash, root.key));
          setTrash(payload);
        } catch (cause) {
          setError(errorMessage(cause));
        } finally {
          setLoading(false);
        }
      }, [root.key]);

      useEffect(() => {
        void load();
      }, [load]);

      const restoreFile = async (batch, file) => {
        if (busy !== null) return;
        setBusy('restore:' + batch + ':' + file);
        setActionError(null);
        setNotice(null);
        try {
          await postJson(API.trashRestore, { root: root.key, batch, file });
          setNotice(tr('trash.restored', { file }));
          await load();
        } catch (cause) {
          setActionError(tr('trash.actionError', { error: errorMessage(cause) }));
        } finally {
          setBusy(null);
        }
      };

      const emptyTrash = async (batch) => {
        if (busy !== null) return;
        const all = batch === undefined || batch === null;
        const confirmText = all ? tr('trash.emptyAllConfirm') : tr('trash.emptyBatchConfirm', { batch: String(batch) });
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(confirmText)) return;
        }
        setBusy(all ? 'empty:all' : 'empty:' + batch);
        setActionError(null);
        setNotice(null);
        try {
          if (all) {
            await postJson(API.trashEmpty, { root: root.key });
          } else {
            await postJson(API.trashEmpty, { root: root.key, batch });
          }
          setNotice(tr('trash.emptied'));
          await load();
        } catch (cause) {
          setActionError(tr('trash.actionError', { error: errorMessage(cause) }));
        } finally {
          setBusy(null);
        }
      };

      if (loading && trash === null) {
        return h('div', { style: cardStyle }, h('div', { style: labelStyle }, tr('trash.loading')));
      }
      if (error !== null && trash === null) {
        return h('div', { style: cardStyle },
          h('div', { style: errorTextStyle }, tr('trash.error', { error })),
          h('button', { type: 'button', style: { ...buttonStyle, marginTop: 8 }, onClick: () => { void load(); } }, tr('page.retry')));
      }

      const batches = batchEntries(trash);
      return h('div', { style: cardStyle },
        h('div', { style: rowStyle },
          h('div', { style: { ...titleStyle, margin: 0, marginRight: 'auto' } }, tr('tab.trash')),
          h('button', { type: 'button', style: buttonStyle, onClick: () => { void load(); } }, tr('page.refresh')),
          batches.length > 0
            ? h('button', {
                type: 'button',
                style: dangerButtonStyle,
                disabled: busy !== null,
                onClick: () => { void emptyTrash(); },
              }, busy === 'empty:all' ? tr('detail.action.working') : tr('trash.emptyAll'))
            : null),
        error !== null ? h('div', { style: { ...errorTextStyle, marginTop: 8 } }, tr('trash.error', { error })) : null,
        notice !== null ? h('div', { style: { ...noticeTextStyle, marginTop: 8 } }, notice) : null,
        actionError !== null ? h('div', { style: { ...errorTextStyle, marginTop: 8 } }, actionError) : null,
        batches.length === 0
          ? h('div', { style: { ...labelStyle, marginTop: 8 } }, tr('trash.empty'))
          : h('div', { style: { marginTop: 8, display: 'grid', gap: 10 } }, batches.map((batchEntry) => {
              const batch = String(batchEntry.batch ?? '');
              const batchFiles = Array.isArray(batchEntry.files) ? batchEntry.files : [];
              return h('div', {
                key: batch,
                style: {
                  padding: 10,
                  borderRadius: 6,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  border: '1px solid var(--dsw-alias-border-l1)',
                },
              },
                h('div', { style: rowStyle },
                  h('span', { style: { ...valueStyle, fontWeight: 600, marginRight: 'auto' } }, tr('trash.batch', { batch })),
                  h('button', {
                    type: 'button',
                    style: dangerButtonStyle,
                    disabled: busy !== null,
                    onClick: () => { void emptyTrash(batch); },
                  }, busy === 'empty:' + batch ? tr('detail.action.working') : tr('trash.emptyBatch'))),
                batchFiles.length === 0
                  ? h('div', { style: labelStyle }, tr('common.none'))
                  : h('div', { style: { display: 'grid', gap: 4, marginTop: 6 } }, batchFiles.map((item) => {
                      const file = String(item.file ?? '');
                      const title = item.meta && typeof item.meta === 'object' && typeof item.meta.title === 'string'
                        ? item.meta.title
                        : '';
                      return h('div', {
                        key: file,
                        style: {
                          ...rowStyle,
                          padding: '4px 6px',
                          borderRadius: 4,
                          background: 'var(--dsw-alias-bg-layer-1)',
                        },
                      },
                        h('span', { style: { ...valueStyle, marginRight: 'auto' } }, title.length > 0 ? title + ' · ' + file : file),
                        typeof item.mtimeMs === 'number'
                          ? h('span', { style: labelStyle }, formatTime(item.mtimeMs))
                          : null,
                        h('button', {
                          type: 'button',
                          style: buttonStyle,
                          disabled: busy !== null,
                          onClick: () => { void restoreFile(batch, file); },
                        }, busy === 'restore:' + batch + ':' + file ? tr('detail.action.working') : tr('trash.restore')));
                    })));
            })));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        translate = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dsh-memory: dictionaries');
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'memory',
          order: 11,
          label: () => translate('entry.label'),
          locale: NS,
        }, (props) => h(ErrorBoundary, null, h(MemoryPage, props)))), 'dsh-memory: settings section');
        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'memory',
          order: 0,
        }, (owner) => h(MemoryIcon, { size: owner && typeof owner.size === 'number' ? owner.size : 16 }))), 'dsh-memory: settings icon');
      },
    };
  },
});
