import {
  collectCampLessonIssues,
  loadCampCatalog,
  loadClassCatalog,
  loadLessonCatalog,
  resolveLessonEndedAt
} from "./crm-adapter.js";
import { issueMonthKey, monthLabel, normalizeHomeworkItems, parseDate } from "./core.js";

const CATEGORY_LABELS = {
  inclass: "课中作业",
  homework: "课后作业"
};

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
  now = new Date(),
  resolveLessonDate = resolveLessonEndedAt,
  onProgress = () => {}
}) {
  const resolved = [];
  const warnings = [];
  let unresolvedCount = 0;
  const current = parseDate(now);
  if (!current) throw new Error("无法识别当前时间");
  for (const [index, lesson] of lessons.entries()) {
    if (!lessonCanBeCounted(lesson, current)) continue;
    let endedAt = lesson?.endedAt || "";
    if (!parseDate(endedAt)) {
      onProgress({
        completed: index,
        total: lessons.length,
        label: `正在识别课节日期：${lesson?.label || lesson?.value || index + 1}`
      });
      try {
        const result = await resolveLessonDate({ campId, classId, lessonOption: lesson });
        if (!lessonCanBeCounted(result, current)) continue;
        endedAt = result?.endedAt || "";
      } catch (error) {
        warnings.push(`${lesson?.label || lesson?.value || "未知课节"}：${error?.message || "日期读取失败"}`);
      }
    }
    if (!parseDate(endedAt)) unresolvedCount += 1;
    else resolved.push({ ...lesson, endedAt });
  }
  if (unresolvedCount) warnings.push(`${unresolvedCount} 个课节无法确认结束时间，已跳过`);
  return {
    lessons: selectCurrentMonthEndedLessons(resolved, now),
    warnings,
    unresolvedCount
  };
}

function reportStatus(item) {
  if (item.submitted < item.total) return "unsubmitted";
  if (item.passed < item.total) return "unpassed";
  return "";
}

export function classifyMonthlyHomeworkRows(issues, classNames = new Map()) {
  const rows = [];
  for (const issue of issues || []) {
    for (const [category, items] of [
      ["inclass", issue.inClassHomework],
      ["homework", issue.homework]
    ]) {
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

export async function buildMonthlyHomeworkReport({
  roster = [],
  overrides = {},
  now = new Date(),
  onProgress = () => {}
} = {}) {
  const monthKey = currentShanghaiMonthKey(now);
  onProgress({ completed: 0, total: 0, label: "正在读取在读营期…" });
  const campCatalog = await loadCampCatalog();
  const activeCamps = (campCatalog.camps || []).filter((camp) => camp.active !== false);
  if (!activeCamps.length) throw new Error("当前账号没有可查询的在读营期");

  const rows = [];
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
      rows.push(...classifyMonthlyHomeworkRows(result.issues, classNames));
      successfulCamps += 1;
    } catch (error) {
      warnings.push(`${camp.label}：${error?.message || "查询失败"}`);
    }
  }

  if (!successfulCamps) throw new Error(warnings[0] || "所有在读营期均查询失败");
  const uniqueStudents = new Set(rows.map((row) => row.studentId).filter(Boolean));
  return {
    rows,
    meta: {
      monthKey,
      monthLabel: monthLabel(monthKey),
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
