import {
  aggregateCounts,
  filterIssues,
  parseDate,
  sortIssuesByStudentId,
  uniqueStudentIds
} from "./core.js";
import { createXlsxWorkbook } from "./xlsx-exporter.js";

const TYPE_LABELS = {
  absence: "旷课",
  inclass: "课中作业未完成",
  homework: "课后作业未完成",
  extension: "课后拓展未完成",
  transfer: "调课",
  mismatch: "班级不一致"
};

const FILTER_LABELS = {
  all: "全部",
  inclass: "课中作业",
  homework: "课后作业",
  extension: "课后拓展",
  absence: "旷课",
  transfer: "调课"
};

const EXPORT_HEADERS = ["学生 ID", "学生名字", "课中作业未完成课节", "课后作业未完成课节", "课后拓展未完成课节", "旷课 / 调课课节"];
const MONTHLY_EXPORT_HEADERS = ["学生 ID", "学生名字", "营期", "班级", "课节", "上课时间", "作业类别", "题型", "状态", "完成进度", "通过进度"];

const HOMEWORK_GROUPS = {
  inclass: { items: "inClassHomework", incomplete: "incompleteInClassHomework" },
  homework: { items: "homework", incomplete: "incompleteHomework" },
  extension: { items: "extensions", incomplete: "incompleteExtensions" }
};

const ATTENDANCE_ISSUES = [
  ["absence", "旷课"],
  ["transfer", "已调课"],
  ["mismatch", "调课待确认"]
];
const EMPTY_TABLE_CELL = '<span class="crm-alert-cell-empty">--</span>';
const STUDENT_TABLE_HEADER = `
  <colgroup><col class="crm-alert-student-column"><col class="crm-alert-lesson-column" span="3"></colgroup>
  <thead><tr><th scope="col">学生信息</th><th scope="col">调课/旷课课节</th><th scope="col">课中作业</th><th scope="col">课后作业</th></tr></thead>`;
const CLASSROOM_TABLE_HEADER = `
  <colgroup><col class="crm-alert-student-column"><col span="2"></colgroup>
  <thead><tr><th scope="col">学生信息</th><th scope="col">课中作业</th><th scope="col">课后作业</th></tr></thead>`;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatDate(value, { dateOnly = false, includeYear = false } = {}) {
  const date = parseDate(value);
  if (!date) return value || "--";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    ...(includeYear ? { year: "numeric" } : {}),
    month: "2-digit",
    day: "2-digit",
    ...(!dateOnly ? { hour: "2-digit", minute: "2-digit", hour12: false } : {})
  }).format(date);
}

function taskProgress(items = []) {
  return (items || [])
    .filter((item) => Number(item.total || 0) > 0)
    .map((item) => {
      const passed = Number(item.passed ?? item.submitted ?? 0);
      const submitted = Number(item.submitted ?? passed);
      const total = Number(item.total || 0);
      return { type: item.type, passed, submitted, total };
    });
}

function taskDetailLines(items) {
  return taskProgress(items).map(({ type, passed, submitted, total }) => {
    const completion = submitted === passed ? "" : ` · 完成 ${submitted}/${total}`;
    return `${type}：通过 ${passed}/${total}${completion}`;
  });
}

function exportTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function safeFilenamePart(value) {
  return String(value || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 48);
}

function typeTags(types) {
  return (types || []).map((type) => `<span class="crm-alert-tag crm-alert-tag--${escapeHtml(type)}">${TYPE_LABELS[type] || escapeHtml(type)}</span>`).join("");
}

const SCOPE_PICKERS = {
  camp: { catalog: "camps", selection: "campIds", legacy: "campId", label: "营期", unit: "个营期", callback: "onCampChange" },
  class: { catalog: "classes", selection: "classIds", legacy: "classId", label: "班级", unit: "个班级", callback: "onClassChange" },
  lesson: { catalog: "lessons", selection: "lessonIds", label: "课节", unit: "节课", callback: "onLessonChange" }
};

function selectedScopeIds(selection, kind) {
  const picker = SCOPE_PICKERS[kind];
  const ids = selection[picker.selection];
  if (Array.isArray(ids)) return ids.map(String);
  return picker.legacy && selection[picker.legacy] ? [String(selection[picker.legacy])] : [];
}

function groupScopeOptions(options) {
  const groups = new Map();
  for (const option of options) {
    const key = String(option.campId ?? "");
    if (!groups.has(key)) groups.set(key, { label: option.campLabel || "", options: [] });
    groups.get(key).options.push(option);
  }
  return [...groups.values()];
}

function lessonOptionsDescending(options) {
  return (options || [])
    .map((option, index) => {
      const match = String(option.label || "").match(/\bP\s*0*(\d+)\b/i);
      return { option, index, sequence: match ? Number(match[1]) : null };
    })
    .sort((left, right) => {
      if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) {
        return right.sequence - left.sequence;
      }
      if (left.sequence !== null) return -1;
      if (right.sequence !== null) return 1;
      return left.index - right.index;
    })
    .map(({ option }) => option);
}

function lessonSequence(value) {
  const match = String(value || "").match(/\bP\s*0*(\d+)\b/i);
  return match ? Number(match[1]) : null;
}

function sortIssuesByLessonDescending(issues) {
  return (issues || [])
    .map((issue, index) => ({ issue, index, sequence: lessonSequence(issue.lessonName) }))
    .sort((left, right) => {
      if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) {
        return right.sequence - left.sequence;
      }
      if (left.sequence !== null) return -1;
      if (right.sequence !== null) return 1;
      const leftTime = parseDate(left.issue.lessonEndedAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
      const rightTime = parseDate(right.issue.lessonEndedAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
      if (leftTime !== rightTime) return rightTime - leftTime;
      return left.index - right.index;
    })
    .map(({ issue }) => issue);
}

function groupMonthlyRowsByStudent(rows, attendance) {
  const students = new Map();
  for (const row of rows) {
    const studentId = String(row.studentId ?? "").trim();
    const studentKey = studentId || Symbol();
    if (!students.has(studentKey)) {
      students.set(studentKey, { studentId, studentName: row.studentName, inclass: new Map(), homework: new Map(), extension: new Map(), attendance: [] });
    }
    const student = students.get(studentKey);
    const isInClass = row.category === "inclass" || (!row.category && row.categoryLabel === "课中作业");
    const lessons = row.category === "extension" ? student.extension : isInClass ? student.inclass : student.homework;
    const lessonKey = JSON.stringify([
      row.campId || row.campName,
      row.classId || row.className,
      row.lessonId || [row.lessonName, row.lessonEndedAt]
    ]);
    if (!lessons.has(lessonKey)) lessons.set(lessonKey, { ...row, tasks: [] });
    lessons.get(lessonKey).tasks.push(row);
  }
  for (const record of attendance) {
    students.get(record.studentId)?.attendance.push(record);
  }
  return [...students.values()];
}

export function groupIssuesByStudent(issues) {
  const groups = new Map();
  for (const issue of sortIssuesByStudentId(issues)) {
    const studentId = String(issue.studentId || "").trim();
    const key = studentId || `issue:${issue.id || groups.size}`;
    if (!groups.has(key)) {
      groups.set(key, {
        studentId,
        studentName: issue.studentName || "",
        issues: [],
        inclass: [],
        homework: [],
        extension: [],
        other: []
      });
    }
    const group = groups.get(key);
    if (!group.studentName && issue.studentName) group.studentName = issue.studentName;
    group.issues.push(issue);
    const issueTypes = issue.issueTypes || [];
    for (const type of ["inclass", "homework", "extension"]) {
      if (issueTypes.includes(type)) group[type].push(issue);
    }
    if (issueTypes.some((type) => type === "absence" || type === "transfer" || type === "mismatch")) {
      group.other.push(issue);
    }
  }
  return [...groups.values()].map((group) => ({
    ...group,
    inclass: sortIssuesByLessonDescending(group.inclass),
    homework: sortIssuesByLessonDescending(group.homework),
    extension: sortIssuesByLessonDescending(group.extension),
    other: sortIssuesByLessonDescending(group.other)
  }));
}

export class AlertUI {
  constructor(callbacks, { classroomMode = false } = {}) {
    this.callbacks = callbacks;
    this.classroomMode = classroomMode;
    this.triggerAnchorFrame = 0;
    this.state = {
      open: false,
      loading: false,
      progress: "",
      error: "",
      roster: [],
      issues: [],
      summaryIssues: null,
      includeExtension: false,
      meta: {},
      catalog: { camps: [], classes: [], lessons: [] },
      selection: { campId: "", classId: "", lessonIds: [] },
      filters: { type: "all", query: "" },
      monthlyReport: { active: classroomMode, filter: "unsubmitted", rows: [], meta: {} }
    };
    this.scopeMenuOpen = "";
    this.scopeDraft = [];
    this.copyFeedback = "";
    this.exportFeedback = "";
    this.queryDraft = "";
    this.copyFeedbackTimer = null;
    this.exportFeedbackTimer = null;
  }

  mount() {
    const root = document.createElement("div");
    root.id = "crm-learning-alert-root";
    const title = this.classroomMode ? "本月未交作业" : "作业统计";
    if (this.classroomMode) root.classList.add("is-classroom-report");
    root.innerHTML = `
      <button class="crm-alert-trigger${this.classroomMode ? " is-classroom-trigger" : ""}" type="button" aria-haspopup="dialog" title="${this.classroomMode ? "打开本月未交作业" : "打开作业统计看板"}">${title}</button>
      <div class="crm-alert-backdrop" hidden></div>
      <aside class="crm-alert-drawer" role="dialog" aria-modal="true" aria-label="${title}" aria-hidden="true">
        <header class="crm-alert-header">
          <div class="crm-alert-header__title">
            <h2>${title}</h2>
            <span class="crm-alert-monthly-caption" hidden></span>
          </div>
          <div class="crm-alert-header__actions">
            ${this.classroomMode ? "" : '<button type="button" data-action="monthly-report">本月未交作业</button>'}
            <button class="crm-alert-icon-button" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
          </div>
        </header>
        <div class="crm-alert-loading-mask" role="status" aria-live="polite" aria-busy="true" hidden>
          <div class="crm-alert-loading-dialog">
            <span class="crm-alert-spinner" aria-hidden="true"></span>
            <strong>正在加载</strong>
            <span data-loading-progress>正在读取 CRM 学情数据…</span>
          </div>
        </div>
        <div class="crm-alert-body">
          <section class="crm-alert-status" aria-live="polite"></section>
          <section class="crm-alert-summary"></section>
          <section class="crm-alert-filters"></section>
          <section class="crm-alert-segments" aria-label="${this.classroomMode ? "查询结果操作" : "异常类型筛选"}"></section>
          <section class="crm-alert-results"></section>
        </div>
        <footer class="crm-alert-notes"></footer>
      </aside>`;
    document.body.appendChild(root);
    this.root = root;
    const trigger = root.querySelector(".crm-alert-trigger");
    this.trigger = trigger;
    if (!this.classroomMode) {
      this.anchorTrigger();
      this.triggerAnchorObserver = new MutationObserver(() => this.scheduleTriggerAnchor());
      this.triggerAnchorObserver.observe(document.body, { childList: true, subtree: true });
    }
    trigger.addEventListener("click", () => this.callbacks.onOpen());
    root.querySelector(".crm-alert-backdrop").addEventListener("click", () => this.close());
    root.querySelector('[data-action="close"]').addEventListener("click", () => this.close({ clearSearch: true }));
    root.addEventListener("click", (event) => this.handleClick(event));
    root.addEventListener("change", (event) => this.handleChange(event));
    root.addEventListener("input", (event) => this.handleInput(event));
    root.addEventListener("keydown", (event) => this.handleKeyDown(event));
    document.addEventListener("click", (event) => {
      if (!this.scopeMenuOpen || event.target.closest(".crm-alert-multi-select")) return;
      this.closeScopeMenu();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (this.scopeMenuOpen) {
        this.closeScopeMenu({ restoreFocus: true });
        return;
      }
      if (this.state.open) this.close();
    });
    this.render();
  }

  scheduleTriggerAnchor() {
    if (this.triggerAnchorFrame) return;
    this.triggerAnchorFrame = requestAnimationFrame(() => {
      this.triggerAnchorFrame = 0;
      this.anchorTrigger();
    });
  }

  anchorTrigger() {
    if (!this.root || !this.trigger) return;
    const teachingTab = [...document.querySelectorAll('[role="tab"]')]
      .find((tab) => String(tab.textContent || "").replace(/\s+/g, "").trim() === "教学期" && tab.getClientRects().length > 0);
    const tabNav = teachingTab?.closest(".ant-tabs-nav");
    if (tabNav) {
      if (this.trigger.parentElement !== tabNav) tabNav.appendChild(this.trigger);
      this.trigger.classList.add("is-page-anchored");
      return;
    }
    if (this.trigger.parentElement !== this.root) this.root.prepend(this.trigger);
    this.trigger.classList.remove("is-page-anchored");
  }

  open() {
    this.state.open = true;
    this.root.querySelector(".crm-alert-backdrop").hidden = false;
    this.root.querySelector(".crm-alert-drawer").classList.add("is-open");
    this.root.querySelector(".crm-alert-drawer").setAttribute("aria-hidden", "false");
    if (this.classroomMode) this.root.querySelector('[data-action="close"]').focus({ preventScroll: true });
  }

  close({ clearSearch = false } = {}) {
    const wasOpen = this.state.open;
    this.scopeMenuOpen = "";
    this.scopeDraft = [];
    this.state.open = false;
    this.root.querySelector(".crm-alert-backdrop").hidden = true;
    this.root.querySelector(".crm-alert-drawer").classList.remove("is-open");
    this.root.querySelector(".crm-alert-drawer").setAttribute("aria-hidden", "true");
    if (clearSearch || (this.classroomMode && wasOpen)) {
      this.clearLocalSearchConditions();
      this.callbacks.onClose?.();
    }
    this.render();
    if (this.classroomMode && wasOpen) this.trigger.focus({ preventScroll: true });
  }

  resetSearchConditions() {
    if (this.state.loading) return;
    this.clearLocalSearchConditions();
    this.callbacks.onReset?.();
    this.render();
  }

  clearLocalSearchConditions() {
    this.state.filters = { type: "all", query: "" };
    this.queryDraft = "";
    this.scopeMenuOpen = "";
    this.scopeDraft = [];
    this.copyFeedback = "";
    this.exportFeedback = "";
  }

  update(patch) {
    const catalog = patch.catalog ? { ...this.state.catalog, ...patch.catalog } : this.state.catalog;
    const selection = patch.selection ? { ...this.state.selection, ...patch.selection } : this.state.selection;
    const monthlyReport = patch.monthlyReport ? { ...this.state.monthlyReport, ...patch.monthlyReport } : this.state.monthlyReport;
    this.state = { ...this.state, ...patch, catalog, selection, monthlyReport };
    if (patch.loading) {
      this.scopeMenuOpen = "";
      this.scopeDraft = [];
    }
    this.render();
  }

  handleClick(event) {
    const button = event.target.closest("button[data-action], button[data-filter-type], button[data-monthly-filter], button[data-row-action], button[data-copy-ids], button[data-export-excel], button[data-scope-menu], button[data-scope-clear], button[data-scope-apply]");
    if (!button) return;
    if (button.dataset.action === "monthly-report") {
      if (this.state.monthlyReport.active) this.callbacks.onMonthlyReportClose?.();
      else this.callbacks.onMonthlyReport?.();
      return;
    }
    if (button.dataset.action === "monthly-reload") {
      this.callbacks.onMonthlyReport?.();
      return;
    }
    if (button.dataset.monthlyFilter) {
      this.state.monthlyReport = { ...this.state.monthlyReport, filter: button.dataset.monthlyFilter };
      this.copyFeedback = "";
      this.render();
      return;
    }
    if (button.dataset.action === "reset") {
      this.resetSearchConditions();
      return;
    }
    if (button.dataset.action === "refresh") {
      this.commitQueryFilter();
      this.callbacks.onRefresh?.();
      return;
    }
    if (button.dataset.scopeMenu) {
      const kind = button.dataset.scopeMenu;
      this.scopeMenuOpen = this.scopeMenuOpen === kind ? "" : kind;
      this.scopeDraft = this.scopeMenuOpen ? selectedScopeIds(this.state.selection, kind) : [];
      this.renderFilters();
      this.root.querySelector(`[data-scope-menu="${kind}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (button.dataset.scopeClear !== undefined) {
      this.scopeDraft = [];
      this.updateScopeMenuChecks();
      return;
    }
    if (button.dataset.scopeApply !== undefined) {
      this.applyScopeSelection();
      return;
    }
    if (button.dataset.copyIds !== undefined) {
      this.copyVisibleStudentIds();
      return;
    }
    if (button.dataset.exportExcel !== undefined) {
      this.exportVisibleResults();
      return;
    }
    if (button.dataset.filterType) {
      this.state.filters.type = button.dataset.filterType;
      this.copyFeedback = "";
      this.render();
      this.callbacks.onFilterChange?.(button.dataset.filterType);
      return;
    }
    const issue = this.state.issues.find((item) => item.id === button.dataset.issueId);
    if (!issue) return;
    if (button.dataset.rowAction === "promote") this.callbacks.onPromote(issue);
    if (button.dataset.rowAction === "restore") this.callbacks.onRestore(issue);
  }

  handleChange(event) {
    if (event.target.hasAttribute("data-include-extension")) {
      if (this.state.loading) return;
      if (!event.target.checked && this.state.filters.type === "extension") this.state.filters.type = "all";
      this.copyFeedback = "";
      this.exportFeedback = "";
      this.callbacks.onIncludeExtensionChange?.(event.target.checked);
      return;
    }
    if (this.scopeMenuOpen && event.target.dataset.scopeOption !== undefined) {
      const selected = new Set(this.scopeDraft);
      if (event.target.checked) selected.add(event.target.value);
      else selected.delete(event.target.value);
      this.scopeDraft = [...selected];
      this.updateScopeMenuChecks();
      return;
    }
    if (this.scopeMenuOpen && event.target.dataset.scopeAll !== undefined) {
      const boxes = this.root.querySelectorAll(".crm-alert-multi-select__menu input[data-scope-option]");
      this.scopeDraft = event.target.checked ? [...boxes].map((box) => box.value) : [];
      this.updateScopeMenuChecks();
      return;
    }
    if (this.scopeMenuOpen && event.target.dataset.scopeGroup !== undefined) {
      const group = event.target.closest(".crm-alert-multi-select__group");
      const selected = new Set(this.scopeDraft);
      for (const box of group.querySelectorAll("input[data-scope-option]")) {
        if (event.target.checked) selected.add(box.value);
        else selected.delete(box.value);
      }
      this.scopeDraft = [...selected];
      this.updateScopeMenuChecks();
      return;
    }
    if (event.target.dataset.filter && event.target.dataset.filter !== "query") {
      this.state.filters[event.target.dataset.filter] = event.target.value;
      this.copyFeedback = "";
      this.render();
    }
  }

  handleInput(event) {
    if (event.target.dataset.filter === "query") {
      this.queryDraft = event.target.value;
      this.copyFeedback = "";
      if (!this.queryDraft.trim() && this.state.filters.query) {
        this.queryDraft = "";
        this.state.filters.query = "";
        this.render();
        const queryInput = this.root.querySelector('input[data-filter="query"]');
        queryInput?.focus({ preventScroll: true });
        queryInput?.setSelectionRange(0, 0);
      }
    }
  }

  handleKeyDown(event) {
    if (event.target.dataset.filter !== "query" || event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    this.commitQueryFilter();
  }

  commitQueryFilter() {
    this.state.filters.query = this.queryDraft.trim();
    this.copyFeedback = "";
    this.render();
  }

  closeScopeMenu({ restoreFocus = false } = {}) {
    const kind = this.scopeMenuOpen;
    this.scopeMenuOpen = "";
    this.scopeDraft = [];
    if (!kind) return;
    this.renderFilters();
    if (restoreFocus) this.root.querySelector(`[data-scope-menu="${kind}"]`)?.focus({ preventScroll: true });
  }

  applyScopeSelection() {
    const kind = this.scopeMenuOpen;
    if (!kind) return;
    const picker = SCOPE_PICKERS[kind];
    const chosen = new Set(this.scopeDraft);
    const ids = this.state.catalog[picker.catalog]
      .map((option) => String(option.value))
      .filter((id) => chosen.has(id));
    const previous = selectedScopeIds(this.state.selection, kind);
    if (kind !== "lesson" && previous.length === ids.length && previous.every((id) => chosen.has(id))) {
      this.closeScopeMenu({ restoreFocus: true });
      return;
    }
    this.closeScopeMenu({ restoreFocus: true });
    this.state.filters.type = "all";
    this.copyFeedback = "";
    this.exportFeedback = "";
    this.callbacks[picker.callback]?.(ids);
  }

  updateScopeMenuChecks() {
    const menu = this.root?.querySelector(".crm-alert-multi-select__menu");
    if (!menu) return;
    const selected = new Set(this.scopeDraft);
    for (const box of menu.querySelectorAll("input[data-scope-option]")) {
      box.checked = selected.has(box.value);
    }
    const updateMaster = (container, selector) => {
      const master = container.querySelector(selector);
      const boxes = [...container.querySelectorAll("input[data-scope-option]")];
      const count = boxes.filter((box) => box.checked).length;
      master.checked = boxes.length > 0 && count === boxes.length;
      master.indeterminate = count > 0 && count < boxes.length;
    };
    updateMaster(menu, "input[data-scope-all]");
    for (const group of menu.querySelectorAll(".crm-alert-multi-select__group")) {
      updateMaster(group, "input[data-scope-group]");
    }
    menu.querySelector("[data-scope-count]").textContent = `已勾选 ${selected.size} 项`;
  }

  render() {
    if (!this.root) return;
    const monthlyActive = Boolean(this.state.monthlyReport?.active);
    this.root.classList.toggle("is-monthly-report", monthlyActive);
    const monthlyButton = this.root.querySelector('.crm-alert-header [data-action="monthly-report"]');
    if (monthlyButton) monthlyButton.textContent = monthlyActive ? "返回常规查询" : "本月未交作业";
    this.root.querySelector(".crm-alert-monthly-caption").hidden = !monthlyActive;
    this.renderStatus();
    if (monthlyActive) {
      this.renderMonthlyReport();
      return;
    }
    const summarySource = Array.isArray(this.state.summaryIssues) ? this.state.summaryIssues : this.state.issues;
    const countedIssues = filterIssues(summarySource, { ...this.state.filters, type: "all" });
    const counts = aggregateCounts(countedIssues);
    this.renderSummary(counts);
    this.renderFilters();
    this.renderSegments();
    this.renderResults();
    this.renderNotes();
  }

  renderMonthlyReport() {
    const report = this.state.monthlyReport || {};
    const rows = this.monthlyReportRows();
    const meta = report.meta || {};
    const uniqueStudents = new Set(rows.map((row) => row.studentId).filter(Boolean));
    const month = meta.monthLabel || "本月";
    const extensionScope = report.includeExtension ? "含课后拓展" : "已排除课后拓展";
    this.root.querySelector(".crm-alert-monthly-caption").textContent = this.classroomMode
      ? `${month} · ${report.classCode || "当前班级"} · ${extensionScope}`
      : `${month}未完成作业 · 全部在读营期与班级 · ${extensionScope}`;

    this.root.querySelector(".crm-alert-summary").innerHTML = `
      <div class="crm-alert-summary__item" data-monthly-metric="students"><span>涉及学员</span><strong>${uniqueStudents.size}</strong></div>
      <div class="crm-alert-summary__item" data-monthly-metric="unsubmitted"><span>未提交明细</span><strong>${this.classroomMode ? rows.length : meta.unsubmittedCount || 0}</strong></div>
      ${this.classroomMode ? "" : `<div class="crm-alert-summary__item" data-monthly-metric="unpassed"><span>已提交未通过</span><strong>${meta.unpassedCount || 0}</strong></div>`}
      <div class="crm-alert-summary__item" data-monthly-metric="scanned"><span>${this.classroomMode ? "已查课节" : "已查班级 / 课节"}</span><strong>${this.classroomMode ? "" : `${meta.classCount || 0} / `}${meta.lessonCount || 0}</strong></div>`;

    const active = report.filter || "unsubmitted";
    const disabled = this.state.loading ? " disabled" : "";
    this.root.querySelector(".crm-alert-filters").innerHTML = this.classroomMode ? `
      <div class="crm-alert-monthly-intro">
        <div class="crm-alert-monthly-controls">
          <input data-filter="query" type="search" value="${escapeHtml(this.queryDraft)}" placeholder="搜索学员、ID 或课节" aria-label="搜索本月报告" enterkeyhint="search" />
        </div>
        <div class="crm-alert-filter-actions">
          ${this.renderExtensionOption(report.includeExtension)}
          <button type="button" class="is-primary" data-action="monthly-reload"${disabled}>重新查询本月</button>
        </div>
      </div>` : this.renderExtensionOption(report.includeExtension);

    const filterButtons = [["unsubmitted", "未提交"], ["unpassed", "已提交未通过"], ["all", "全部明细"]]
      .map(([value, label]) => `<button type="button" data-monthly-filter="${value}" class="${active === value ? "is-active" : ""}"${disabled}>${label}</button>`)
      .join("");
    this.root.querySelector(".crm-alert-segments").innerHTML = `
      ${this.classroomMode ? "" : `<div class="crm-alert-segment-buttons">${filterButtons}</div>`}
      <div class="crm-alert-result-heading crm-alert-monthly-result-tools"></div>`;

    this.renderMonthlyResults();
    const warnings = meta.warnings || [];
    this.root.querySelector(".crm-alert-notes").innerHTML = `
      ${warnings.length ? `<details><summary>${warnings.length} 条数据提示</summary><ul>${warnings.slice(0, 30).map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul></details>` : ""}
      ${meta.generatedAt ? `<p>生成时间：${escapeHtml(formatDate(meta.generatedAt))} · 扫描 ${meta.campCount || 0} 个营期、${meta.classCount || 0} 个班级、${meta.lessonCount || 0} 节已结束课程、${meta.scannedStudentCount || 0} 名学员</p>` : ""}`.trim();
  }

  renderMonthlyResults() {
    const meta = this.state.monthlyReport?.meta || {};
    const visible = this.visibleMonthlyRows();
    const target = this.root.querySelector(".crm-alert-results");
    const tools = this.root.querySelector(".crm-alert-monthly-result-tools");
    if (!this.state.loading && !this.state.error && meta.generatedAt && !visible.length) {
      tools.innerHTML = "";
      if (this.classroomMode) {
        const title = !meta.lessonCount ? "未查到本月已结束的课节"
          : meta.scannedStudentCount === 0 ? "未读取到学员作业记录" : "未找到未提交的作业";
        const description = !meta.lessonCount ? "仅统计已结束课程，可展开底部的数据提示。"
          : meta.scannedStudentCount === 0 ? "可以重新查询，或核对 CRM 教学期的课节明细。"
            : "可以清空搜索，查看当前班级的全部未提交明细。";
        target.innerHTML = `<div class="crm-alert-empty"><strong>${title}</strong><span>${description}</span></div>`;
      } else {
        target.innerHTML = '<div class="crm-alert-empty"><strong>当前筛选没有未完成作业</strong><span>可以切换状态筛选，或确认本月课程是否已经结束。</span></div>';
      }
    } else if (!meta.generatedAt && !this.state.loading) {
      tools.innerHTML = "";
      target.innerHTML = this.classroomMode
        ? '<div class="crm-alert-empty"><strong>尚未生成本月报告</strong><span>点击“重新查询本月”读取当前班级。</span></div>'
        : '<div class="crm-alert-empty"><strong>尚未生成本月报告</strong><span>返回常规查询后，可再次打开“本月未交作业”发起查询。</span></div>';
    } else {
      const attendance = this.classroomMode ? [] : this.state.monthlyReport?.attendance || [];
      const students = groupMonthlyRowsByStudent(visible, attendance);
      const idCount = students.filter((student) => student.studentId).length;
      tools.innerHTML = `
        <span class="crm-alert-monthly-result-count">${students.length} 名学员 · ${visible.length} 条明细</span>
        ${this.renderResultActions(`复制去重 ID（${idCount}）`)}`;
      target.innerHTML = `
        <div class="crm-alert-table-wrap crm-alert-student-table-wrap" role="region" aria-label="本月作业明细表" tabindex="0">
          <table class="crm-alert-table crm-alert-student-table crm-alert-monthly-table${this.classroomMode ? "" : " crm-alert-four-column-table"}">
            ${this.classroomMode ? CLASSROOM_TABLE_HEADER : STUDENT_TABLE_HEADER}
            <tbody>${students.map((student) => this.renderMonthlyRow(student)).join("")}</tbody>
          </table>
        </div>`;
    }
  }

  renderMonthlyRow(student) {
    const extension = student.extension.size ? `<div class="crm-alert-after-class-extension">
      <span class="crm-alert-lesson-badge">课后拓展</span>
      ${this.renderMonthlyLessons(student.extension)}
    </div>` : "";
    return `<tr>
      ${this.renderStudentInfo(student)}
      ${this.classroomMode ? "" : `<td>${this.renderOtherLessons(sortIssuesByLessonDescending(student.attendance)) || EMPTY_TABLE_CELL}</td>`}
      <td>${this.renderMonthlyLessons(student.inclass) || EMPTY_TABLE_CELL}</td>
      <td>${this.renderMonthlyLessons(student.homework) + extension || EMPTY_TABLE_CELL}</td>
    </tr>`;
  }

  renderMonthlyLessons(lessons) {
    const showStatus = !this.classroomMode && this.state.monthlyReport?.filter === "all";
    return sortIssuesByLessonDescending([...lessons.values()]).map((lesson) => {
      const location = [lesson.campName, lesson.className].filter(Boolean).join(" / ");
      return this.renderLessonDetails(lesson, location, lesson.tasks.map((task) => this.renderMonthlyTask(task, showStatus)).join(""));
    }).join("");
  }

  renderMonthlyTask(task, showStatus) {
    const type = String(task.workType || "作业").replace(/^OJ题$/i, "OJ");
    const fraction = (count) => {
      const severity = Number(task.submitted) === 0 ? "is-zero" : Number(count) < Number(task.total) ? "is-partial" : "";
      return `<span class="${severity}">${escapeHtml(count)}/${escapeHtml(task.total)}</span>`;
    };
    const progress = Number(task.submitted) === Number(task.passed)
      ? fraction(task.submitted)
      : `<span>完成 ${fraction(task.submitted)}</span><span aria-hidden="true">·</span><span>通过 ${fraction(task.passed)}</span>`;
    return `<div class="crm-alert-lesson-badges">
      <span class="crm-alert-monthly-work-type">${escapeHtml(type)}</span>
      <span class="crm-alert-monthly-progress">${progress}</span>
      ${showStatus ? `<span class="crm-alert-lesson-badge crm-alert-monthly-status--${escapeHtml(task.status)}">${escapeHtml(task.statusLabel)}</span>` : ""}
    </div>`;
  }

  monthlyReportRows() {
    const { rows = [], includeExtension } = this.state.monthlyReport;
    const inScope = rows.filter((row) => row.category !== "extension" || includeExtension);
    if (!this.classroomMode) return inScope;
    return inScope.filter((row) => row.status === "unsubmitted" && ["inclass", "homework", "extension"].includes(row.category));
  }

  visibleMonthlyRows() {
    const report = this.state.monthlyReport || {};
    const filter = this.classroomMode ? "unsubmitted" : report.filter || "unsubmitted";
    const terms = this.classroomMode ? this.state.filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
    return this.monthlyReportRows().filter((row) => {
      if (filter !== "all" && row.status !== filter) return false;
      if (!terms.length) return true;
      const searchable = [row.studentId, row.studentName, row.campName, row.className, row.lessonName, row.categoryLabel, row.workType]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => searchable.includes(term));
    });
  }

  renderActiveResults() {
    const { scrollLeft = 0, scrollTop = 0 } = this.root?.querySelector(".crm-alert-student-table-wrap") || {};
    if (this.state.monthlyReport?.active) this.renderMonthlyResults();
    else this.renderResults();
    if (scrollLeft || scrollTop) {
      this.root.querySelector(".crm-alert-student-table-wrap")?.scrollTo(scrollLeft, scrollTop);
    }
  }

  renderStatus() {
    const target = this.root.querySelector(".crm-alert-status");
    const loadingMask = this.root.querySelector(".crm-alert-loading-mask");
    const drawer = this.root.querySelector(".crm-alert-drawer");
    loadingMask.hidden = !this.state.loading;
    loadingMask.querySelector("[data-loading-progress]").textContent = this.state.progress || "正在读取 CRM 学情数据…";
    drawer.setAttribute("aria-busy", String(this.state.loading));
    if (this.state.error) {
      target.innerHTML = `<div class="crm-alert-banner crm-alert-banner--error">${escapeHtml(this.state.error)}</div>`;
    } else {
      target.innerHTML = "";
    }
  }

  renderSummary(counts) {
    const target = this.root.querySelector(".crm-alert-summary");
    target.innerHTML = `
      <div class="crm-alert-summary__item crm-alert-summary__item--absence"><span>旷课</span><strong>${counts.absence}</strong></div>
      <div class="crm-alert-summary__item crm-alert-summary__item--homework"><span>作业未完成</span><strong>${counts.homework}</strong></div>
      ${this.state.includeExtension ? `<div class="crm-alert-summary__item crm-alert-summary__item--extension"><span>拓展未完成</span><strong>${counts.extension}</strong></div>` : ""}
      <div class="crm-alert-summary__item crm-alert-summary__item--transfer"><span>调课 / 待确认</span><strong>${counts.transfer}</strong></div>`;
  }

  renderFilters() {
    const target = this.root.querySelector(".crm-alert-filters");
    const { selection, loading } = this.state;
    target.innerHTML = `
      <div class="crm-alert-query-controls">
        <div class="crm-alert-filter-grid">
          ${this.renderScopePicker("camp", loading)}
          ${this.renderScopePicker("class", loading || !selectedScopeIds(selection, "camp").length)}
          ${this.renderScopePicker("lesson", loading || !selectedScopeIds(selection, "class").length)}
          <input data-filter="query" type="search" value="${escapeHtml(this.queryDraft)}" placeholder="搜索学员姓名或 ID" aria-label="搜索学员" enterkeyhint="search" />
        </div>
        <div class="crm-alert-filter-actions">
          ${this.renderExtensionOption(this.state.includeExtension)}
          <button type="button" data-action="reset"${loading ? " disabled" : ""}>重置</button>
          <button type="button" class="is-primary" data-action="refresh"${loading ? " disabled" : ""}>重新加载</button>
        </div>
      </div>`;
    if (this.scopeMenuOpen) this.updateScopeMenuChecks();
  }

  renderExtensionOption(checked) {
    return `<label class="crm-alert-extension-option"><input type="checkbox" data-include-extension${checked ? " checked" : ""}${this.state.loading ? " disabled" : ""}>是否统计课后拓展</label>`;
  }

  renderScopePicker(kind, disabled) {
    const picker = SCOPE_PICKERS[kind];
    const options = this.state.catalog[picker.catalog] || [];
    const ids = new Set(selectedScopeIds(this.state.selection, kind));
    const selected = options.filter((option) => ids.has(String(option.value)));
    const allSelected = options.length > 1 && options.length === selected.length;
    const label = selected.length === 1
      ? selected[0].label
      : selected.length > 1
        ? `${allSelected ? "全部" : "已选"} ${selected.length} ${picker.unit}`
        : `请选择${picker.label}`;
    const open = this.scopeMenuOpen === kind && !disabled && options.length > 0;
    const menuId = `crm-alert-scope-${kind}`;
    const optionMarkup = (items) => items.map((option) => `
      <label><input type="checkbox" data-scope-option value="${escapeHtml(option.value)}"><span>${escapeHtml(option.label)}</span></label>`).join("");
    const groups = !open ? "" : groupScopeOptions(options).map((group) => {
      const items = kind === "lesson" ? lessonOptionsDescending(group.options) : group.options;
      if (!group.label) return optionMarkup(items);
      return `<div class="crm-alert-multi-select__group" role="group" aria-label="${escapeHtml(group.label)}">
        <label class="crm-alert-multi-select__group-title"><input type="checkbox" data-scope-group aria-label="全选 ${escapeHtml(group.label)} 的${picker.label}"><span>${escapeHtml(group.label)}</span></label>
        ${optionMarkup(items)}
      </div>`;
    }).join("");
    return `
      <div class="crm-alert-multi-select${open ? " is-open" : ""}">
        <button type="button" class="crm-alert-multi-select__trigger" data-scope-menu="${kind}"
          aria-label="选择${picker.label}：${escapeHtml(label)}" aria-expanded="${open}"${open ? ` aria-controls="${menuId}"` : ""}${disabled || !options.length ? " disabled" : ""}>
          <span>${escapeHtml(label)}</span><span aria-hidden="true">▾</span>
        </button>
        ${open ? `
          <div id="${menuId}" class="crm-alert-multi-select__menu" role="group" aria-label="${picker.label}多选">
            <label class="crm-alert-multi-select__all"><input type="checkbox" data-scope-all>全选</label>
            <div class="crm-alert-multi-select__options">${groups}</div>
            <div class="crm-alert-multi-select__actions">
              <span data-scope-count aria-live="polite"></span>
              <button type="button" data-scope-clear>清空</button>
              <button type="button" class="is-primary" data-scope-apply>${kind === "lesson" ? "确定并查询" : "确定"}</button>
            </div>
          </div>` : ""}
      </div>`;
  }

  combinedScope() {
    const { selection } = this.state;
    return selectedScopeIds(selection, "camp").length > 1 || selectedScopeIds(selection, "class").length > 1;
  }

  issueLocation(issue) {
    const campId = String(issue.campId || "");
    const camp = issue.campName || this.selectedOptionLabel(this.state.catalog.camps, campId) || campId;
    const classId = String(issue.currentClassId || "");
    const classOption = classId && this.state.catalog.classes.find((option) => {
      if (String(option.campId || "") !== campId) return false;
      return [option.crmId, option.classId, option.id, option.label].some((value) => value != null && String(value) === classId);
    });
    const className = classOption?.label || classId || (issue.queryClassNames || []).join("、");
    return { camp, className };
  }

  renderSegments() {
    const target = this.root.querySelector(".crm-alert-segments");
    const active = this.state.filters.type;
    const disabled = this.state.loading ? " disabled" : "";
    const filterButtons = [["all", "全部"], ["inclass", "课中作业"], ["homework", "课后作业"], ["extension", "课后拓展"], ["absence", "旷课"], ["transfer", "调课"]]
      .filter(([value]) => value !== "extension" || this.state.includeExtension)
      .map(([value, label]) =>
      `<button type="button" data-filter-type="${value}" class="${active === value ? "is-active" : ""}"${disabled}>${label}</button>`
    ).join("");
    target.innerHTML = `
      <div class="crm-alert-segment-buttons">${filterButtons}</div>
      <div class="crm-alert-result-heading crm-alert-monthly-result-tools"></div>`;
  }

  renderResults() {
    if (!this.root) return;
    const target = this.root.querySelector(".crm-alert-results");
    const tools = this.root.querySelector(".crm-alert-monthly-result-tools");
    if (tools) tools.innerHTML = "";
    if (!selectedScopeIds(this.state.selection, "camp").length && !this.state.loading) {
      target.innerHTML = '<div class="crm-alert-empty"><strong>请选择营期</strong><span>可勾选多个营期，确认后加载对应班级。</span></div>';
      return;
    }
    if (!selectedScopeIds(this.state.selection, "class").length && !this.state.loading) {
      target.innerHTML = '<div class="crm-alert-empty"><strong>请选择班级</strong><span>在每个所选营期下勾选一个或多个班级。</span></div>';
      return;
    }
    if (!(this.state.selection.lessonIds || []).length && !this.state.loading) {
      target.innerHTML = '<div class="crm-alert-empty"><strong>请选择课节</strong><span>在每个所选营期下勾选课节，点击“确定并查询”汇总作业数据。</span></div>';
      return;
    }
    if (!this.state.meta?.refreshedAt && !this.state.loading && !this.state.error) {
      target.innerHTML = '<div class="crm-alert-empty"><strong>准备读取作业数据</strong><span>课节和学员数据加载完成后会显示在这里。</span></div>';
      return;
    }
    const visible = this.visibleIssues();
    const students = groupIssuesByStudent(visible);
    if (!this.state.loading && !this.state.error && !students.length) {
      target.innerHTML = '<div class="crm-alert-empty"><strong>没有符合条件的作业明细</strong><span>可以调整筛选条件或刷新数据。</span></div>';
      return;
    }
    if (tools) tools.innerHTML = `
      <span class="crm-alert-monthly-result-count">${students.length} 名学生 · ${visible.length} 条记录</span>
      ${this.renderResultActions(`复制当前结果 ID（${uniqueStudentIds(visible).length}）`)}`;
    target.innerHTML = `
      <div class="crm-alert-table-wrap crm-alert-student-table-wrap" role="region" aria-label="作业明细表" tabindex="0">
        <table class="crm-alert-table crm-alert-student-table crm-alert-four-column-table">
          ${STUDENT_TABLE_HEADER}
          <tbody>${students.map((student) => this.renderStudentRow(student)).join("")}</tbody>
        </table>
      </div>`;
  }

  renderResultActions(copyLabel) {
    return `<div class="crm-alert-result-actions">
      <button type="button" data-copy-ids><i class="crm-alert-action-icon crm-alert-action-icon--copy" aria-hidden="true"></i><span>${escapeHtml(this.copyFeedback || copyLabel)}</span></button>
      <button type="button" data-export-excel><i class="crm-alert-action-icon crm-alert-action-icon--export" aria-hidden="true"></i><span>${escapeHtml(this.exportFeedback || "导出 Excel")}</span></button>
    </div>`;
  }

  renderStudentInfo(student) {
    return `<td class="crm-alert-student-info">
      <strong>${escapeHtml(student.studentName || "未命名学员")}</strong>
      ${student.studentId ? `<small class="crm-alert-student-id">${escapeHtml(student.studentId)}</small>` : EMPTY_TABLE_CELL}
    </td>`;
  }

  renderStudentRow(student) {
    const homework = this.renderHomeworkLessons(student.homework, "homework");
    const extension = this.state.includeExtension && student.extension.length ? `<div class="crm-alert-after-class-extension">
      <span class="crm-alert-lesson-badge">课后拓展</span>
      ${this.renderHomeworkLessons(student.extension, "extension")}
    </div>` : "";
    return `<tr>
      ${this.renderStudentInfo(student)}
      <td>${this.renderOtherLessons(student.other) || EMPTY_TABLE_CELL}</td>
      <td>${this.renderHomeworkLessons(student.inclass, "inclass") || EMPTY_TABLE_CELL}</td>
      <td>${homework + extension || EMPTY_TABLE_CELL}</td>
    </tr>`;
  }

  issueTaskItems(issue, category) {
    const config = HOMEWORK_GROUPS[category];
    if (!config) return [];
    return Array.isArray(issue[config.incomplete]) ? issue[config.incomplete] : (issue[config.items] || []);
  }

  issueLocationLabel(issue) {
    if (!this.combinedScope()) return "";
    const { camp, className } = this.issueLocation(issue);
    return [camp, className].filter(Boolean).join(" / ");
  }

  renderHomeworkLessons(issues, category) {
    return issues.map((issue) => {
      const { camp, className } = this.issueLocation(issue);
      const tasks = taskProgress(this.issueTaskItems(issue, category));
      return this.renderLessonDetails(issue, [camp, className].filter(Boolean).join(" / "), tasks.map((task) =>
        this.renderMonthlyTask({ ...task, workType: task.type }, false)
      ).join(""));
    }).join("");
  }

  renderOtherLessons(issues) {
    return issues.map((issue) => {
      const badges = ATTENDANCE_ISSUES
        .filter(([type]) => issue.issueTypes?.includes(type))
        .map(([type, label]) => `<span class="crm-alert-lesson-badge crm-alert-lesson-badge--${type}">${label}</span>`);
      return this.renderLessonIssue(issue, badges);
    }).join("");
  }

  renderLessonIssue(issue, badges) {
    const { camp, className } = issue.className
      ? { camp: issue.campName, className: issue.className } : this.issueLocation(issue);
    const location = [camp, className].filter(Boolean).join(" / ");
    const tooltip = [issue.lessonName, location].filter(Boolean).join(" · ");
    return this.renderLessonDetails(issue, tooltip, badges.length ? `<div class="crm-alert-lesson-badges">${badges.join("")}</div>` : "");
  }

  renderLessonDetails(lesson, location, content) {
    const date = parseDate(lesson.lessonEndedAt);
    const details = [location, date && formatDate(date, { includeYear: true })].filter(Boolean).join(" · ");
    return `<div class="crm-alert-lesson-issue"${details ? ` title="${escapeHtml(details)}"` : ""}>
      <div class="crm-alert-monthly-lesson-heading">
        <strong>${escapeHtml(lesson.lessonName || "未命名课节")}</strong>
        ${date ? `<time datetime="${date.toISOString()}">${formatDate(date, { dateOnly: true })}</time>` : ""}
      </div>
      ${content}
    </div>`;
  }

  visibleIssues() {
    return sortIssuesByStudentId(filterIssues(this.state.issues, this.state.filters));
  }

  exportHomeworkLessons(issues, category) {
    if (!issues.length) return "--";
    return issues.map((issue) => {
      const location = this.issueLocationLabel(issue);
      return [
        issue.lessonName || "未命名课节",
        location,
        ...taskDetailLines(this.issueTaskItems(issue, category))
      ].filter(Boolean).join("\n");
    }).join("\n\n");
  }

  exportOtherLessons(issues) {
    if (!issues.length) return "--";
    return issues.map((issue) => {
      const labels = ATTENDANCE_ISSUES.filter(([type]) => issue.issueTypes?.includes(type)).map(([, label]) => label);
      return [issue.lessonName || "未命名课节", this.issueLocationLabel(issue), labels.join("、")].filter(Boolean).join("\n");
    }).join("\n\n");
  }

  async copyVisibleStudentIds() {
    const monthlyActive = Boolean(this.state.monthlyReport?.active);
    const visible = monthlyActive ? this.visibleMonthlyRows() : this.visibleIssues();
    const ids = monthlyActive
      ? [...new Set(visible.map((row) => String(row.studentId || "").trim()).filter(Boolean))]
      : uniqueStudentIds(visible);
    if (!ids.length) return;
    try {
      await this.writeClipboard(ids.join("\n"));
      this.copyFeedback = `已复制 ${ids.length} 个 ID`;
    } catch {
      this.copyFeedback = "复制失败，请重试";
    }
    clearTimeout(this.copyFeedbackTimer);
    this.renderActiveResults();
    this.copyFeedbackTimer = setTimeout(() => {
      this.copyFeedback = "";
      this.renderActiveResults();
    }, 1800);
  }

  exportVisibleResults() {
    const monthlyActive = Boolean(this.state.monthlyReport?.active);
    const visible = monthlyActive ? this.visibleMonthlyRows() : this.visibleIssues();
    if (!visible.length) return;

    try {
      let headers;
      let rows;
      let sheetName;
      let filenameParts;
      if (monthlyActive) {
        const report = this.state.monthlyReport || {};
        headers = MONTHLY_EXPORT_HEADERS;
        rows = visible.map((row) => [
          String(row.studentId || "--"),
          row.studentName || "未命名学员",
          row.campName || "--",
          row.className || "--",
          row.lessonName || "--",
          formatDate(row.lessonEndedAt),
          row.categoryLabel || "--",
          row.workType || "--",
          row.statusLabel || "--",
          `${row.submitted}/${row.total}`,
          `${row.passed}/${row.total}`
        ]);
        sheetName = "本月未完成作业";
        filenameParts = ["CRM本月作业报告", report.meta?.monthLabel, exportTimestamp()];
      } else {
        const students = groupIssuesByStudent(visible);
        headers = this.state.includeExtension ? EXPORT_HEADERS : EXPORT_HEADERS.filter((_, index) => index !== 4);
        rows = students.map((student) => [
          String(student.studentId || "--"),
          student.studentName || "未命名学员",
          this.exportHomeworkLessons(student.inclass, "inclass"),
          this.exportHomeworkLessons(student.homework, "homework"),
          ...(this.state.includeExtension ? [this.exportHomeworkLessons(student.extension, "extension")] : []),
          this.exportOtherLessons(student.other)
        ]);
        sheetName = "作业明细";
        const combined = this.combinedScope();
        const campLabel = combined ? "多营期班级" : this.selectedOptionLabel(this.state.catalog.camps, selectedScopeIds(this.state.selection, "camp")[0]);
        const classLabel = combined ? "" : this.selectedOptionLabel(this.state.catalog.classes, selectedScopeIds(this.state.selection, "class")[0]);
        const filterLabel = FILTER_LABELS[this.state.filters.type] || "全部";
        filenameParts = ["CRM作业明细", campLabel, classLabel, filterLabel, exportTimestamp()];
      }

      const blob = createXlsxWorkbook({ headers, rows, sheetName });
      const filename = filenameParts.map(safeFilenamePart).filter(Boolean).join("_");
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${filename}.xlsx`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      this.exportFeedback = monthlyActive
        ? `已导出 ${visible.length} 条`
        : `已导出 ${groupIssuesByStudent(visible).length} 名学生`;
    } catch {
      this.exportFeedback = "导出失败，请重试";
    }

    clearTimeout(this.exportFeedbackTimer);
    this.renderActiveResults();
    this.exportFeedbackTimer = setTimeout(() => {
      this.exportFeedback = "";
      this.renderActiveResults();
    }, 1800);
  }

  selectedOptionLabel(options, selectedValue) {
    return (options || []).find((option) => String(option.value) === String(selectedValue))?.label || "";
  }

  async writeClipboard(text) {
    if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("copy failed");
  }

  renderNotes() {
    const target = this.root.querySelector(".crm-alert-notes");
    const warnings = this.state.meta?.warnings || [];
    const refreshedAt = this.state.meta?.refreshedAt;
    target.innerHTML = `
      ${warnings.length ? `<details><summary>${warnings.length} 条数据提示</summary><ul>${warnings.slice(0, 20).map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul></details>` : ""}
      ${refreshedAt ? `<p>最后刷新：${escapeHtml(formatDate(refreshedAt))} · CRM 实时查询</p>` : ""}`.trim();
  }
}
