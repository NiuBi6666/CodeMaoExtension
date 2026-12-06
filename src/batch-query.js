import { collectAllIssues, collectCampLessonIssues, collectCategoryRows } from "./crm-adapter.js";

export async function querySelectedScopes({
  scopes,
  roster,
  overrides,
  categoryType = "all",
  includeExtension = false,
  onProgress = () => {}
}, {
  queryClass = collectAllIssues,
  queryCamp = collectCampLessonIssues,
  queryCategory = collectCategoryRows
} = {}) {
  if (categoryType === "extension" && !includeExtension) {
    throw new Error("请先勾选“是否统计课后拓展”");
  }

  const jobs = scopes.flatMap((scope) => {
    const lessonIds = [...new Set(scope.lessonIds)];
    const lessonOptions = scope.lessons.filter((lesson) => lessonIds.includes(lesson.value));
    const chosen = new Set(scope.classIds);
    const classes = scope.classes.filter((item) => chosen.has(item.value));
    if (!classes.length || !lessonIds.length) return [];
    const options = { campId: scope.campId, lessonIds, lessonOptions, roster, overrides };
    if (categoryType === "all" && classes.length > 1 && classes.length === scope.classes.length) {
      return [{
        label: scope.campName + " · 全部班级",
        run: () => queryCamp(options),
        classes
      }];
    }
    return classes.map((item) => ({
      label: scope.campName + " · " + item.label,
      classes: [item],
      run: categoryType === "all"
        ? () => queryClass({ ...options, classId: item.value })
        : () => queryCategory({ ...options, classId: item.value, categoryType })
    }));
  });

  const rows = new Map();
  const warnings = [];
  let loaded = 0;
  for (const [index, job] of jobs.entries()) {
    onProgress({ label: job.label, completed: index + 1, total: jobs.length });
    try {
      const result = await job.run();
      for (const record of result.issues) {
        let issue = record;
        if (!includeExtension) {
          const originalTypes = record.issueTypes || [];
          const issueTypes = originalTypes.filter((type) => type !== "extension");
          // Keep ordinary rows and rows with other issues in the "all" result.
          if (originalTypes.includes("extension") && !issueTypes.length) continue;
          issue = { ...record, issueTypes, extensions: [], incompleteExtensions: [] };
        }
        const queried = job.classes.find((item) => item.value === issue.currentClassId || item.label === issue.currentClassId);
        const labels = rows.get(issue.id)?.queryClassNames || [];
        const winner = queried?.label || (job.classes.length === 1 ? job.classes[0].label : "");
        rows.set(issue.id, { ...issue, queryClassNames: [...new Set(winner ? [...labels, winner] : labels)] });
      }
      warnings.push(...(result.meta?.warnings || []).map((warning) => job.label + "：" + warning));
      loaded += 1;
    } catch (error) {
      warnings.push(job.label + "：" + (error.message || "读取失败"));
    }
  }
  if (!loaded) throw new Error(warnings.join("；") || "请先选择要查询的班级和课节");
  return {
    issues: [...rows.values()],
    meta: {
      warnings: [...new Set(warnings)],
      refreshedAt: new Date().toISOString(),
      scopeCount: scopes.length,
      classCount: scopes.reduce((total, scope) => total + scope.classIds.length, 0)
    }
  };
}
