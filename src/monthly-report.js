import {
  collectCampLessonIssues,
  loadCampCatalog,
  loadClassCatalog,
  loadLessonCatalog,
  mapWithConcurrency,
  normalizeClassKey,
  resolveLessonEndedAt
} from "./crm-adapter.js";
import { issueMonthKey, monthLabel, normalizeHomeworkItems, parseDate } from "./core.js";

const CATEGORY_LABELS = {
  inclass: "课中作业",
  homework: "课后作业",
  extension: "课后拓展"
};
const LESSON_DATE_CONCURRENCY = 4;

export function currentShanghaiMonthKey(now = new Date()) {
  const key = issueMonthKey({ lessonEndedAt: now });
  if (key === "unknown") throw new Error("无法识别当前月份");
  return key;
}

function lessonCanBeCounted(lesson, now) {
  const startsAt = parseDate(lesson?.startsAt);
  return lesson?.phase !== "not-started" && lesson?.phase !== "in-progress" && (!startsAt || startsAt <= now);
}

export function selectCurrentMonthEndedLessons(lessons, now = new Date()) {
  const current = parseDate(now);
  if (!current) throw new Error("无法识别当前时间");
  const monthKey = currentShanghaiMonthKey(current);
  return (lessons || []).filter((lesson) => {
    const endedAt = parseDate(lesson?.endedAt);
    return Boolean(lessonCanBeCounted(lesson, current) && endedAt && endedAt <= current && issueMonthKey({ lessonEndedAt: endedAt }) === monthKey);
  });
}

export async function resolveCurrentMonthLessons({
  lessons = [],
  campId,
  classId,
  classOption,
  now = new Date(),
  resolveLessonDate = resolveLessonEndedAt,
  onProgress = () => {}
}) {
  const current = parseDate(now);
  if (!current) throw new Error("无法识别当前时间");
  const monthKey = currentShanghaiMonthKey(current);
  const resolved = [];
  const pending = [];
  for (const [index, lesson] of lessons.entries()) {
    const catalogAllowsLesson = lessonCanBeCounted(lesson, current);
    const catalogEnd = parseDate(lesson.endedAt);
    const catalogDate = catalogEnd || parseDate(lesson.startsAt);
    const verifyClassStatus = classOption && (!catalogAllowsLesson || catalogEnd > current)
      && (!catalogDate || issueMonthKey({ lessonEndedAt: catalogDate }) === monthKey);
    if (!catalogAllowsLesson && !verifyClassStatus) continue;
    if (verifyClassStatus || !catalogEnd) {
      pending.push({ lesson, verifyClassStatus, index });
    } else {
      resolved[index] = lesson;
    }
  }
  let completed = 0;
  const reportProgress = () => onProgress({
    completed, total: pending.length, label: "正在识别课节日期"
  });
  if (pending.length) reportProgress();
  const results = await mapWithConcurrency(pending, LESSON_DATE_CONCURRENCY, async ({ lesson, verifyClassStatus }) => {
    try {
      const result = await resolveLessonDate({ campId, classId, lessonOption: lesson, ...(classOption ? { classOption } : {}) });
      if (!lessonCanBeCounted(result, current)) return {};
      const endedAt = result?.endedAt || (result?.phase === "ended" ? result.startsAt : "");
      if (!parseDate(endedAt)) return { unresolved: true };
      return { lesson: {
        ...lesson,
        endedAt,
        phase: result?.phase || "",
        startsAt: result?.startsAt || (verifyClassStatus ? "" : lesson.startsAt)
      } };
    } catch (error) {
      return { unresolved: true, warning: `${lesson.label || lesson.value || "未知课节"}：${error?.message || "日期读取失败"}` };
    } finally {
      completed += 1;
      reportProgress();
    }
  });
  const warnings = [];
  let unresolvedCount = 0;
  for (const [index, result] of results.entries()) {
    if (result.lesson) resolved[pending[index].index] = result.lesson;
    if (result.unresolved) unresolvedCount += 1;
    if (result.warning) warnings.push(result.warning);
  }
  if (unresolvedCount) warnings.push(`${unresolvedCount} 个课节无法确认结束时间，已跳过`);
  return {
    lessons: selectCurrentMonthEndedLessons(resolved, current),
    warnings,
    unresolvedCount
  };
}

function reportStatus(item) {
  if (item.submitted < item.total) return "unsubmitted";
  if (item.passed < item.total) return "unpassed";
  return "";
}

export function classifyMonthlyHomeworkRows(issues, classNames = new Map(), { includeExtension = false } = {}) {
  const rows = [];
  for (const issue of issues || []) {
    for (const [category, items] of [
      ["inclass", issue.inClassHomework],
      ["homework", issue.homework],
      ["extension", issue.extensions]
    ]) {
      if (category === "extension" && !includeExtension) continue;
      for (const [itemIndex, item] of normalizeHomeworkItems(items).entries()) {
        if (item.total <= 0) continue;
        const status = reportStatus(item);
        if (!status) continue;
        const classId = String(issue.currentClassId || "").trim();
        rows.push({
          id: [issue.id, category, item.type, itemIndex].join(":"),
          studentId: String(issue.studentId || "").trim(),
          studentName: issue.studentName || "未命名学员",
          campId: issue.campId || "",
          campName: issue.campName || issue.campId || "",
          classId,
          className: classNames.get(classId) || classId || "未识别班级",
          lessonId: issue.lessonId || "",
          lessonName: issue.lessonName || issue.lessonId || "",
          lessonEndedAt: issue.lessonEndedAt || "",
          category,
          categoryLabel: CATEGORY_LABELS[category],
          workType: item.type || "作业",
          status,
          statusLabel: status === "unsubmitted" ? "未提交" : "已提交未通过",
          submitted: item.submitted,
          passed: item.passed,
          total: item.total
        });
      }
    }
  }
  return rows.sort((left, right) => {
    const classOrder = `${left.campName}\u0000${left.className}`.localeCompare(
      `${right.campName}\u0000${right.className}`,
      "zh-CN",
      { numeric: true }
    );
    if (classOrder) return classOrder;
    const lessonOrder = (parseDate(right.lessonEndedAt)?.getTime() || 0) - (parseDate(left.lessonEndedAt)?.getTime() || 0);
    if (lessonOrder) return lessonOrder;
    return String(right.studentId).localeCompare(String(left.studentId), "zh-CN", { numeric: true });
  });
}

export function monthlyAttendanceRecords(issues, classNames, now) {
  const current = parseDate(now);
  const monthKey = currentShanghaiMonthKey(current);
  const records = new Map();
  for (const issue of issues || []) {
    const tags = issue.issueTypes?.filter((type) => ["absence", "transfer", "mismatch"].includes(type)) || [];
    const studentId = String(issue.studentId ?? "").trim();
    const endedAt = parseDate(issue.lessonEndedAt);
    if (!tags.length || !studentId || !endedAt || endedAt > current || issueMonthKey({ lessonEndedAt: endedAt }) !== monthKey) continue;
    const { campId, campName, lessonId, lessonName, lessonEndedAt } = issue;
    const classId = issue.currentClassId;
    const key = JSON.stringify([studentId, campId, classId, lessonId || lessonName, endedAt.getTime()]);
    const previous = records.get(key);
    records.set(key, {
      studentId, campName, className: classNames.get(classId) || classId, lessonName, lessonEndedAt,
      issueTypes: [...new Set([...(previous?.issueTypes || []), ...tags])]
    });
  }
  return [...records.values()];
}

export async function buildClassMonthlyHomeworkReport({
  classCode,
  includeExtension = false,
  now = new Date(),
  onProgress = () => {}
} = {}, {
  listCamps = loadCampCatalog,
  listClasses = loadClassCatalog,
  listLessons = loadLessonCatalog,
  resolveLessonDate = resolveLessonEndedAt,
  collectClassIssues = collectCampLessonIssues
} = {}) {
  const classKey = normalizeClassKey(classCode);
  if (!classKey) throw new Error("无法识别当前课堂的班级");
  const monthKey = currentShanghaiMonthKey(now);
  onProgress({ completed: 0, total: 0, label: "正在识别当前班级…" });
  const { camps = [] } = await listCamps();
  // The visible camp code is a prefix of the classroom's class code. Check
  // those camps first, while still supporting catalogs with a descriptive label.
  const hasCampPrefix = (camp) => {
    const campCode = normalizeClassKey(camp.label).match(/^\d{4,8}-\d+(?=$|[^\d])/);
    return campCode && classKey.startsWith(campCode[0] + "E");
  };
  const orderedCamps = [...camps].sort((a, b) => Number(Boolean(hasCampPrefix(b))) - Number(Boolean(hasCampPrefix(a))));
  let selected;
  let failedCatalogs = 0;
  for (const camp of orderedCamps) {
    let classes;
    try {
      ({ classes = [] } = await listClasses(camp.value));
    } catch {
      failedCatalogs += 1;
      continue;
    }
    const matches = classes.filter((option) => (
      [option.value, option.label, ...(option.aliases || [])].some((value) => normalizeClassKey(value) === classKey)
    ));
    if (matches.length > 1) throw new Error("CRM 返回了多个同名班级，无法确认当前班级");
    if (matches.length === 1) {
      selected = { camp, classOption: matches[0] };
      break;
    }
  }
  if (!selected) {
    throw new Error(failedCatalogs
      ? "部分 CRM 班级目录未能读取，请在 CRM 工作台重新加载后再试"
      : "当前教师的 CRM 班级目录中未找到该班级");
  }

  const { camp, classOption } = selected;
  const { lessons } = await listLessons(camp.value, { endedLessonsOnly: true });
  const resolution = await resolveCurrentMonthLessons({
    lessons,
    campId: camp.value,
    classId: classOption.value,
    classOption,
    now,
    resolveLessonDate,
    onProgress
  });
  const result = resolution.lessons.length ? await collectClassIssues({
    campId: camp.value,
    classOption,
    lessonOptions: resolution.lessons,
    now,
    endedLessonsOnly: true,
    onProgress
  }) : { issues: [], meta: {} };
  const classKeys = new Set([classKey, classOption.value, classOption.label, ...(classOption.aliases || [])]
    .map(normalizeClassKey).filter(Boolean));
  const issues = (result.issues || []).filter((issue) => (
    issue.studentId && classKeys.has(normalizeClassKey(issue.currentClassId)) &&
    selectCurrentMonthEndedLessons([{ endedAt: issue.lessonEndedAt }], now).length > 0
  ));
  const rows = classifyMonthlyHomeworkRows(issues, undefined, { includeExtension })
    .filter((row) => row.status === "unsubmitted")
    .map((row) => ({ ...row, classId: classOption.value, className: classKey }));
  const warnings = [...resolution.warnings, ...(result.meta?.warnings || [])];
  if (!resolution.lessons.length) warnings.push(`未查到当前班级在${monthLabel(monthKey)}已结束的课节`);
  return {
    rows,
    meta: {
      monthKey,
      monthLabel: monthLabel(monthKey),
      includeExtension,
      generatedAt: new Date().toISOString(),
      classCode: classKey,
      className: classKey,
      campCount: 1,
      classCount: 1,
      lessonCount: resolution.lessons.length,
      scannedStudentCount: new Set(issues.map((issue) => issue.studentId)).size,
      studentCount: new Set(rows.map((row) => row.studentId)).size,
      unsubmittedCount: rows.length,
      unpassedCount: 0,
      warnings
    }
  };
}

export async function buildMonthlyHomeworkReport({
  roster = [],
  overrides = {},
  includeExtension = false,
  now = new Date(),
  onProgress = () => {}
} = {}) {
  const monthKey = currentShanghaiMonthKey(now);
  onProgress({ completed: 0, total: 0, label: "正在读取在读营期…" });
  const campCatalog = await loadCampCatalog();
  const activeCamps = (campCatalog.camps || []).filter((camp) => camp.active !== false);
  if (!activeCamps.length) throw new Error("当前账号没有可查询的在读营期");

  const rows = [];
  const attendance = [];
  const warnings = [];
  const classKeys = new Set();
  const lessonKeys = new Set();
  const scannedStudents = new Set();
  let successfulCamps = 0;

  for (const [campIndex, camp] of activeCamps.entries()) {
    onProgress({
      completed: campIndex,
      total: activeCamps.length,
      label: `正在读取营期：${camp.label}`
    });
    try {
      const [classCatalog, lessonCatalog] = await Promise.all([
        loadClassCatalog(camp.value),
        loadLessonCatalog(camp.value, { endedLessonsOnly: true })
      ]);
      const firstClassId = classCatalog.classes?.[0]?.value;
      if (!firstClassId) {
        warnings.push(`${camp.label}：没有可识别的班级`);
        continue;
      }
      for (const item of classCatalog.classes || []) classKeys.add(`${camp.value}:${item.value}`);
      const resolution = await resolveCurrentMonthLessons({
        lessons: lessonCatalog.lessons,
        campId: camp.value,
        classId: firstClassId,
        now,
        onProgress
      });
      warnings.push(...resolution.warnings.map((warning) => `${camp.label}：${warning}`));
      if (!resolution.lessons.length) {
        warnings.push(`${camp.label}：${monthLabel(monthKey)}没有已结束课节`);
        successfulCamps += 1;
        continue;
      }

      const classNames = new Map((classCatalog.classes || []).map((item) => [String(item.value), item.label]));
      for (const lesson of resolution.lessons) lessonKeys.add(`${camp.value}:${lesson.value}`);

      const result = await collectCampLessonIssues({
        campId: camp.value,
        lessonOptions: resolution.lessons,
        roster,
        overrides,
        now,
        endedLessonsOnly: true,
        onProgress: ({ completed, total, label }) => onProgress({
          completed,
          total,
          label: `${camp.label} / ${label}`
        })
      });
      warnings.push(...(result.meta?.warnings || []));
      for (const issue of result.issues || []) {
        if (issue.studentId) scannedStudents.add(`${camp.value}:${issue.studentId}`);
      }
      rows.push(...classifyMonthlyHomeworkRows(result.issues, classNames, { includeExtension }));
      attendance.push(...monthlyAttendanceRecords(result.issues, classNames, now));
      successfulCamps += 1;
    } catch (error) {
      warnings.push(`${camp.label}：${error?.message || "查询失败"}`);
    }
  }

  if (!successfulCamps) throw new Error(warnings[0] || "所有在读营期均查询失败");
  const uniqueStudents = new Set(rows.map((row) => row.studentId).filter(Boolean));
  return {
    rows,
    attendance: attendance.filter(({ studentId }) => uniqueStudents.has(studentId)),
    meta: {
      monthKey,
      monthLabel: monthLabel(monthKey),
      includeExtension,
      generatedAt: new Date().toISOString(),
      campCount: activeCamps.length,
      classCount: classKeys.size,
      lessonCount: lessonKeys.size,
      scannedStudentCount: scannedStudents.size,
      studentCount: uniqueStudents.size,
      unsubmittedCount: rows.filter((row) => row.status === "unsubmitted").length,
      unpassedCount: rows.filter((row) => row.status === "unpassed").length,
      warnings
    }
  };
}
