import { loadCampCatalog, loadClassCatalog, loadLessonCatalog } from "./crm-adapter.js";
import {
  clearHomeClassOverride,
  loadMonthlyReportHistory,
  loadOverrides,
  loadRoster,
  saveMonthlyReportHistory,
  setHomeClassOverride
} from "./storage.js";
import {
  ensureRankingConnection,
  rankingStatus,
  rememberRankingCamp,
  startRankingScheduler,
  syncRankingCamp
} from "./ranking-sync.js";
import { AlertUI } from "./ui.js";
import { buildMonthlyHomeworkReport } from "./monthly-report.js";
import { querySelectedScopes } from "./batch-query.js";

const HOMEWORK_CATEGORIES = new Set(["inclass", "homework", "extension"]);

export async function startApp() {
  let roster = await loadRoster();
  let overrides = await loadOverrides();
  let monthlyHistory = await loadMonthlyReportHistory();
  let issues = [];
  let meta = {};
  let baseIssues = [];
  let baseMeta = {};
  let activeFilterType = "all";
  let loadingPromise = null;
  let requestGeneration = 0;
  let catalog = { camps: [], classes: [], lessons: [] };
  let selection = { campIds: [], classIds: [], lessonIds: [] };
  const classesByCamp = new Map();
  const lessonsByCamp = new Map();
  let ranking = { connected: false, syncing: false, lastSyncAt: "", message: "" };
  let monthlyReport = { active: false, filter: "unsubmitted", rows: [], meta: {}, history: monthlyHistory };

  const updateRanking = (patch) => {
    ranking = { ...ranking, ...patch };
    ui.update({ ranking });
  };

  const ui = new AlertUI({
    onOpen: async () => {
      ui.open();
      if (!ranking.connected && !ranking.syncing) void refreshRankingConnection();
      if (!catalog.camps.length && !loadingPromise) await loadCamps();
    },
    onClose: () => clearSearchState({ clearCamps: true }),
    onReset: () => resetSearchConditions(),
    onRefresh: () => refresh(),
    onCampChange: changeCamps,
    onClassChange: changeClasses,
    onLessonChange: changeLessons,
    onFilterChange: (type) => loadCategory(type),
    onPromote: promoteHomeClass,
    onRestore: restoreHomeClass,
    onMonthlyReport: () => loadMonthlyReport(),
    onMonthlyHistoryChange: (index) => {
      const entry = monthlyHistory[Number(index)];
      if (!entry || loadingPromise) return;
      monthlyReport = {
        active: true,
        filter: "unsubmitted",
        rows: entry.rows || [],
        meta: entry.meta || {},
        history: monthlyHistory
      };
      ui.update({ monthlyReport, error: "", progress: "" });
    },
    onMonthlyReportClose: () => {
      if (loadingPromise) return;
      monthlyReport = { ...monthlyReport, active: false };
      ui.update({ monthlyReport, error: "", progress: "" });
    },
    onRankingRetry: () => refreshRankingConnection({ force: true }),
    onRankingSync: async () => {
      if (selection.campIds.length !== 1) return;
      updateRanking({ syncing: true, message: "正在准备训练营数据…" });
      try {
        const result = await syncRankingCamp({
          campId: selection.campIds[0],
          roster,
          overrides,
          force: true,
          onProgress: ({ completed, total, label }) => updateRanking({
            syncing: true,
            message: total > 0 ? `${label}（${completed}/${total}）` : label
          })
        });
        updateRanking({ ...(await rankingStatus()), syncing: false, message: result.message });
      } catch (error) {
        updateRanking({ ...(await rankingStatus()), syncing: false, message: error.message || "同步失败" });
      }
    }
  });
  ui.mount();
  ui.update({ roster, issues, meta, catalog, selection, ranking, monthlyReport, summaryIssues: null });
  updateRanking(await rankingStatus());
  void refreshRankingConnection();
  startRankingScheduler({
    getRoster: () => roster,
    getOverrides: () => overrides,
    onState: updateRanking
  });

  async function loadMonthlyReport() {
    if (loadingPromise) return loadingPromise;
    const generation = requestGeneration;
    monthlyReport = { active: true, filter: "unsubmitted", rows: [], meta: {}, history: monthlyHistory };
    ui.update({
      monthlyReport,
      loading: true,
      progress: "正在准备本月未交作业报告…",
      error: ""
    });
    loadingPromise = (async () => {
      try {
        const result = await buildMonthlyHomeworkReport({
          roster,
          overrides,
          onProgress: ({ completed, total, label }) => {
            if (generation !== requestGeneration) return;
            ui.update({
              progress: total > 0 ? `${label}（${completed}/${total}）` : label
            });
          }
        });
        if (generation !== requestGeneration) return;
        try {
          monthlyHistory = await saveMonthlyReportHistory(result);
        } catch {
          // The live report remains usable even if local history storage is full.
        }
        monthlyReport = {
          active: true,
          filter: "unsubmitted",
          rows: result.rows,
          meta: result.meta,
          history: monthlyHistory
        };
        ui.update({ monthlyReport, loading: false, progress: "", error: "" });
      } catch (error) {
        if (generation === requestGeneration) {
          monthlyReport = { active: true, filter: "unsubmitted", rows: [], meta: {}, history: monthlyHistory };
          ui.update({
            monthlyReport,
            loading: false,
            progress: "",
            error: error?.message || "本月作业报告生成失败"
          });
        }
      } finally {
        if (generation === requestGeneration) loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  async function refreshRankingConnection(options = {}) {
    updateRanking({ syncing: true, message: "正在识别 CRM 教师…" });
    try {
      updateRanking({ syncing: true, message: "正在连接 CodeDog…" });
      updateRanking({ ...(await ensureRankingConnection(options)), syncing: false, message: "已自动连接" });
    } catch (error) {
      updateRanking({ ...(await rankingStatus()), connected: false, syncing: false, message: error.message || "无法连接 CodeDog，请稍后重试" });
    }
  }

  async function loadCamps() {
    if (loadingPromise) return loadingPromise;
    const generation = requestGeneration;
    loadingPromise = (async () => {
      ui.update({ loading: true, progress: "正在加载营期…", error: "" });
      try {
        const result = await loadCampCatalog();
        if (generation !== requestGeneration) return;
        catalog = { camps: result.camps, classes: [], lessons: [] };
        selection = { campIds: [], classIds: [], lessonIds: [] };
        issues = [];
        meta = {};
        baseIssues = [];
        baseMeta = {};
        ui.update({ catalog, selection, issues, meta, summaryIssues: null, loading: false, progress: "", error: "" });
      } catch (error) {
        if (generation === requestGeneration) {
          ui.update({ loading: false, progress: "", error: error.message || "营期加载失败" });
        }
      } finally {
        if (generation === requestGeneration) loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  function clearResults() {
    issues = [];
    meta = {};
    baseIssues = [];
    baseMeta = {};
  }

  function refreshOptions() {
    const classes = selection.campIds.flatMap((id) => classesByCamp.get(id) || []);
    const lessonCampIds = new Set(classes.filter((item) => selection.classIds.includes(item.value)).map((item) => item.campId));
    const lessons = selection.campIds.filter((id) => lessonCampIds.has(id)).flatMap((id) => lessonsByCamp.get(id) || []);
    catalog = { ...catalog, classes, lessons };
    const knownClasses = new Set(classes.map((item) => item.value));
    const knownLessons = new Set(lessons.map((item) => item.value));
    selection = {
      ...selection,
      classIds: selection.classIds.filter((id) => knownClasses.has(id)),
      lessonIds: selection.lessonIds.filter((id) => knownLessons.has(id))
    };
  }

  function updateSelection() {
    refreshOptions();
    activeFilterType = "all";
    clearResults();
    ui.update({ selection, catalog, issues, meta, summaryIssues: null, error: "", progress: "" });
  }

  async function changeCamps(ids) {
    if (loadingPromise) return loadingPromise;
    const requested = new Set(ids.map(String));
    const campIds = catalog.camps.map((camp) => String(camp.value)).filter((id) => requested.has(id));
    selection = { ...selection, campIds };
    updateSelection();
    if (campIds.length === 1) void rememberRankingCamp(campIds[0]);
    return loadOptions("classes", campIds);
  }

  async function changeClasses(ids) {
    if (loadingPromise) return loadingPromise;
    selection = { ...selection, classIds: ids.map(String) };
    updateSelection();
    const selectedKeys = new Set(selection.classIds);
    const campIds = [...new Set(catalog.classes.filter((item) => selectedKeys.has(item.value)).map((item) => item.campId))];
    return loadOptions("lessons", campIds);
  }

  async function loadOptions(kind, campIds) {
    const entries = kind === "classes" ? classesByCamp : lessonsByCamp;
    const pending = campIds.filter((id) => !entries.has(id));
    if (!pending.length) return;
    const classOptions = kind === "classes";
    const caption = classOptions ? "班级" : "课节";
    const load = classOptions ? loadClassCatalog : loadLessonCatalog;
    const generation = requestGeneration;
    loadingPromise = (async () => {
      ui.update({ loading: true, progress: "正在加载所选营期的" + caption + "…", error: "" });
      const failures = [];
      for (const campId of pending) {
        const campLabel = catalog.camps.find((camp) => String(camp.value) === campId)?.label || campId;
        try {
          const result = await load(campId);
          if (generation !== requestGeneration) return;
          entries.set(campId, result[kind].map((option) => {
            const crmId = String(option.value);
            return { ...option, value: JSON.stringify([campId, crmId]), crmId, campId, campLabel };
          }));
        } catch (error) {
          if (generation !== requestGeneration) return;
          failures.push(campLabel + "：" + (error.message || "加载失败"));
        }
      }
      if (generation !== requestGeneration) return;
      refreshOptions();
      loadingPromise = null;
      ui.update({
        selection, catalog, loading: false, progress: "",
        error: failures.length ? caption + "加载失败 · " + failures.join("；") : ""
      });
    })();
    return loadingPromise;
  }

  function selectedScopes() {
    const classKeys = new Set(selection.classIds);
    const lessonKeys = new Set(selection.lessonIds);
    return selection.campIds.map((campId) => {
      const campName = catalog.camps.find((camp) => String(camp.value) === campId)?.label || campId;
      const classes = (classesByCamp.get(campId) || []).map((item) => ({ ...item, value: item.crmId }));
      const lessons = (lessonsByCamp.get(campId) || []).map((item) => ({ ...item, value: item.crmId }));
      const classIds = catalog.classes.filter((item) => item.campId === campId && classKeys.has(item.value)).map((item) => item.crmId);
      const lessonIds = catalog.lessons.filter((item) => item.campId === campId && lessonKeys.has(item.value)).map((item) => item.crmId);
      return { campId, campName, classIds, classes, lessonIds, lessons };
    });
  }

  async function changeLessons(ids) {
    if (loadingPromise) return loadingPromise;
    selection = { ...selection, lessonIds: ids.map(String) };
    updateSelection();
    if (selection.lessonIds.length) return runScopeQuery();
  }

  async function runScopeQuery({ categoryType = "all" } = {}) {
    if (loadingPromise) return loadingPromise;
    const scopes = selectedScopes();
    if (!scopes.length) return;
    const missing = scopes.filter(({ classIds, lessonIds }) => !classIds.length || !lessonIds.length);
    if (missing.length) {
      ui.update({ error: "请为每个已选营期至少勾选一个班级和一节课 · " + missing.map((scope) => scope.campName).join("、") });
      return;
    }
    const generation = requestGeneration;
    loadingPromise = (async () => {
      ui.update({ loading: true, progress: "正在查询所选营期、班级和课节…", error: "" });
      try {
        const result = await querySelectedScopes({
          scopes, roster, overrides, categoryType,
          onProgress: ({ label, completed, total }) => {
            if (generation !== requestGeneration) return;
            ui.update({ progress: label + (total ? "（" + completed + "/" + total + "）" : "") });
          }
        });
        if (generation !== requestGeneration) return;
        issues = result.issues;
        meta = result.meta;
        if (categoryType === "all") {
          baseIssues = issues;
          baseMeta = meta;
        }
        ui.update({ issues, meta, roster, summaryIssues: baseMeta.refreshedAt ? baseIssues : null, loading: false, progress: "", error: "" });
      } catch (error) {
        if (generation === requestGeneration) {
          issues = [];
          meta = {};
          if (categoryType === "all") {
            baseIssues = [];
            baseMeta = {};
          }
          ui.update({ issues, meta, summaryIssues: baseMeta.refreshedAt ? baseIssues : null, loading: false, progress: "", error: error.message || "作业查询失败" });
        }
      } finally {
        if (generation === requestGeneration) loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  async function loadCategory(type) {
    if (loadingPromise) return loadingPromise;
    activeFilterType = type || "all";
    if (!HOMEWORK_CATEGORIES.has(activeFilterType)) {
      issues = baseIssues;
      meta = baseMeta;
      ui.update({ issues, meta, summaryIssues: baseMeta.refreshedAt ? baseIssues : null, loading: false, progress: "", error: "" });
      return;
    }
    if (selection.lessonIds.length) return runScopeQuery({ categoryType: activeFilterType });
  }

  async function refresh() {
    if (loadingPromise) return loadingPromise;
    if (!selection.campIds.length) return loadCamps();
    const generation = requestGeneration;
    if (selection.campIds.some((id) => !classesByCamp.has(id))) {
      await loadOptions("classes", selection.campIds);
      if (generation !== requestGeneration || selection.campIds.some((id) => !classesByCamp.has(id))) return;
    }
    const scopes = selectedScopes();
    const missingLessons = scopes.filter(({ campId, classIds }) => classIds.length && !lessonsByCamp.has(campId));
    if (missingLessons.length) {
      await loadOptions("lessons", missingLessons.map(({ campId }) => campId));
      if (generation !== requestGeneration || missingLessons.some(({ campId }) => !lessonsByCamp.has(campId))) return;
    }
    const categoryType = activeFilterType;
    await runScopeQuery();
    if (generation === requestGeneration && baseMeta.refreshedAt && HOMEWORK_CATEGORIES.has(categoryType)) {
      return runScopeQuery({ categoryType });
    }
  }

  function resetSearchConditions() {
    if (loadingPromise) return;
    clearSearchState({ clearCamps: false });
  }

  function clearSearchState({ clearCamps }) {
    requestGeneration += 1;
    loadingPromise = null;
    activeFilterType = "all";
    selection = { campIds: [], classIds: [], lessonIds: [] };
    classesByCamp.clear();
    lessonsByCamp.clear();
    catalog = clearCamps
      ? { camps: [], classes: [], lessons: [] }
      : { ...catalog, classes: [], lessons: [] };
    issues = [];
    meta = {};
    baseIssues = [];
    baseMeta = {};
    monthlyReport = { ...monthlyReport, active: false };
    ui.update({ selection, catalog, issues, meta, monthlyReport, summaryIssues: null, loading: false, error: "", progress: "" });
  }

  async function promoteHomeClass(issue) {
    const generation = requestGeneration;
    overrides = await setHomeClassOverride(
      issue.campId,
      issue.studentId,
      issue.currentClassId,
      issue.currentClassTime,
      issue.lessonEndedAt
    );
    if (generation !== requestGeneration) return;
    issues = [];
    ui.update({ issues, error: "", progress: "常驻班级已更新，正在重新判定…" });
    await refresh();
  }

  async function restoreHomeClass(issue) {
    const generation = requestGeneration;
    overrides = await clearHomeClassOverride(issue.campId, issue.studentId);
    if (generation !== requestGeneration) return;
    issues = [];
    ui.update({ issues, error: "", progress: "已恢复初始班级，正在重新判定…" });
    await refresh();
  }
}
