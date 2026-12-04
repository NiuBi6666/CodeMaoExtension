import { overrideKey } from "./core.js";

const KEYS = {
  roster: "crmLearningAlert.roster",
  overrides: "crmLearningAlert.overrides",
  triggerPosition: "crmLearningAlert.triggerPosition",
  monthlyReports: "crmLearningAlert.monthlyReports"
};

function getStorage() {
  if (!globalThis.chrome?.storage?.local) throw new Error("扩展本地存储不可用");
  return chrome.storage.local;
}

export async function loadRoster() {
  const data = await getStorage().get(KEYS.roster);
  return Array.isArray(data[KEYS.roster]) ? data[KEYS.roster] : [];
}

export async function saveRoster(records) {
  await getStorage().set({ [KEYS.roster]: records || [] });
}

export async function loadTriggerPosition() {
  const data = await getStorage().get(KEYS.triggerPosition);
  const position = data[KEYS.triggerPosition];
  const x = Number(position?.x);
  const y = Number(position?.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export async function saveTriggerPosition(position) {
  const x = Number(position?.x);
  const y = Number(position?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  await getStorage().set({ [KEYS.triggerPosition]: { x, y } });
}

export async function loadOverrides() {
  const data = await getStorage().get(KEYS.overrides);
  return data[KEYS.overrides] && typeof data[KEYS.overrides] === "object" ? data[KEYS.overrides] : {};
}

export async function setHomeClassOverride(campId, studentId, classId, classTime, effectiveAt = "") {
  const overrides = await loadOverrides();
  overrides[overrideKey(campId, studentId)] = {
    classId: String(classId || "").trim(),
    classTime: String(classTime || "").trim(),
    effectiveAt: effectiveAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  await getStorage().set({ [KEYS.overrides]: overrides });
  return overrides;
}

export async function clearHomeClassOverride(campId, studentId) {
  const overrides = await loadOverrides();
  delete overrides[overrideKey(campId, studentId)];
  await getStorage().set({ [KEYS.overrides]: overrides });
  return overrides;
}

export async function loadMonthlyReportHistory() {
  const data = await getStorage().get(KEYS.monthlyReports);
  return Array.isArray(data[KEYS.monthlyReports]) ? data[KEYS.monthlyReports] : [];
}

export async function saveMonthlyReportHistory(report) {
  const history = await loadMonthlyReportHistory();
  const entry = {
    rows: Array.isArray(report?.rows) ? report.rows : [],
    meta: report?.meta && typeof report.meta === "object" ? report.meta : {},
    savedAt: new Date().toISOString()
  };
  const next = [entry, ...history].slice(0, 12);
  await getStorage().set({ [KEYS.monthlyReports]: next });
  return next;
}
