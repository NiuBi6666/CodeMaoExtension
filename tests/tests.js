import { querySelectedScopes } from "../src/batch-query.js";
import { classroomClassCode, findClassroomToolbar, isClassroomBoard } from "../src/classroom-context.js";
import { requestCrmReport } from "../src/classroom-relay.js";
import {
  buildIssues,
  hasCategoryWorkIssue,
  homeworkGraceDeadline,
  inferLessonEndedAt,
  incompleteHomework,
  isLessonDue,
  filterIssues,
  issueMonthKey,
  sortIssuesByStudentId,
  sortIssuesNewestFirst,
  uniqueStudentIds,
  uniqueMonthOptions
} from "../src/core.js";
import { parseCsv, parseXlsx, validateRosterRows } from "../src/importer.js";
import {
  extractCamps,
  extractClasses,
  extractClassSchedules,
  extractExtensions,
  extractHomework,
  extractInClassHomework,
  extractLessons,
  extractStudentPage,
  findDataUpdatedAt,
  groupMonthlyRecordsByEndTime,
  normalizeCompletionRate,
  normalizeStudentRecord,
  selectLatestLessonJob,
  teacherIdFromState
} from "../src/crm-adapter.js";
import { createXlsxWorkbook } from "../src/xlsx-exporter.js";
import { loadMonthlyReportHistory, saveMonthlyReportHistory } from "../src/storage.js";
import { AlertUI, groupIssuesByStudent } from "../src/ui.js";
import {
  buildClassMonthlyHomeworkReport,
  classifyMonthlyHomeworkRows,
  currentShanghaiMonthKey,
  monthlyAttendanceRecords,
  resolveCurrentMonthLessons,
  selectCurrentMonthEndedLessons
} from "../src/monthly-report.js";

const tests = [];
function test(name, callback) { tests.push({ name, callback }); }
function equal(actual, expected, message = "") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`.trim());
  }
}
function ok(value, message = "expected truthy value") { if (!value) throw new Error(message); }

function installChromeMock(initial = {}) {
  const values = structuredClone(initial);
  const chromeApi = globalThis.chrome;
  Object.defineProperty(chromeApi, "storage", {
    configurable: true,
    value: {
      local: {
        get: async (key) => ({ [key]: values[key] }),
        set: async (patch) => Object.assign(values, patch),
        remove: async (key) => { delete values[key]; }
      }
    }
  });
  return values;
}

test("CRM 教师 ID 优先从已捕获请求中识别", () => {
  equal(teacherIdFromState({
    captures: {
      campInfo: { url: "https://api-live-class-crm.codemao.cn/live/camp/getCampInfo?internalTeacherId=29413" }
    }
  }, []), "29413");
  equal(teacherIdFromState({ captures: {} }, [
    { name: "https://api-live-class-crm.codemao.cn/live/camp/queryLessonByCampId?internalTeacherId=555" }
  ]), "555");
});

test("本月报告历史只保留最近12次", async () => {
  installChromeMock();
  for (let sequence = 0; sequence < 13; sequence += 1) {
    await saveMonthlyReportHistory({ rows: [{ studentId: String(sequence) }], meta: { sequence } });
  }
  const history = await loadMonthlyReportHistory();
  equal(history.length, 12);
  equal(history[0].meta.sequence, 12);
  equal(history[11].meta.sequence, 1);
});

test("本月报告只选择北京时间当月且已经结束的课节", () => {
  const lessons = [
    { value: "previous", endedAt: "2026-11-30T23:59:59+08:00" },
    { value: "ended", endedAt: "2026-12-03T10:00:00+08:00" },
    { value: "future", endedAt: "2026-12-05T10:00:00+08:00" },
    { value: "P80", phase: "not-started", endedAt: "2026-12-03T10:00:00+08:00" },
    { value: "P79", phase: "in-progress", endedAt: "2026-12-03T10:00:00+08:00" },
    { value: "unknown", endedAt: "" }
  ];
  equal(
    selectCurrentMonthEndedLessons(lessons, "2026-12-04T20:00:00+08:00").map((lesson) => lesson.value),
    ["ended"]
  );
  equal(currentShanghaiMonthKey("2026-11-30T16:30:00Z"), "2026-12");
});

test("本月报告区分未提交和已提交未通过并排除拓展", () => {
  const issues = [{
    id: "camp:lesson:student:class",
    studentId: "1001",
    studentName: "测试学员",
    campId: "camp",
    campName: "测试营期",
    lessonId: "lesson",
    lessonName: "P1",
    lessonEndedAt: "2026-12-03T10:00:00+08:00",
    currentClassId: "class-a",
    inClassHomework: [
      { type: "创作题", submitted: 0, passed: 0, total: 1 },
      { type: "已完成题", submitted: 1, passed: 1, total: 1 },
      { type: "未布置题", submitted: 0, passed: 0, total: 0 }
    ],
    homework: [
      { type: "OJ题", submitted: 2, passed: 1, total: 2 },
      { type: "客观题", submitted: 1, passed: 0, total: 2 }
    ],
    extensions: [{ type: "课后拓展", submitted: 0, passed: 0, total: 3 }]
  }];
  const rows = classifyMonthlyHomeworkRows(issues, new Map([["class-a", "A班"]]));

  equal(rows.map((row) => [row.category, row.workType, row.status]), [
    ["inclass", "创作题", "unsubmitted"],
    ["homework", "OJ题", "unpassed"],
    ["homework", "客观题", "unsubmitted"]
  ]);
  ok(rows.every((row) => row.className === "A班"));
  ok(rows.every((row) => row.category !== "extension"));
  const optedIn = classifyMonthlyHomeworkRows(issues, undefined, { includeExtension: true });
  equal(optedIn.filter(({ category }) => category === "extension").map(({ categoryLabel, status }) => [categoryLabel, status]),
    [["课后拓展", "unsubmitted"]]);
});

test("本月报告可补齐缺少日期的课节并继续严格筛选当月", async () => {
  const checked = [];
  const result = await resolveCurrentMonthLessons({
    lessons: [
      { value: "known", label: "P1", endedAt: "2026-12-01T10:00:00+08:00" },
      { value: "resolved", label: "P2", endedAt: "" },
      { value: "unresolved", label: "P3", endedAt: "" },
      { value: "P80", startsAt: "2026-12-05T19:00:00+08:00" },
      { value: "P79", phase: "in-progress" },
      { value: "not-started", phase: "not-started" },
      { value: "status-from-query" }
    ],
    campId: "camp",
    classId: "class",
    now: "2026-12-04T20:00:00+08:00",
    resolveLessonDate: async ({ lessonOption }) => {
      checked.push(lessonOption.value);
      if (lessonOption.value === "resolved") return { endedAt: "2026-12-03T10:00:00+08:00" };
      if (lessonOption.value === "status-from-query") return { phase: "in-progress", endedAt: "2026-12-03T10:00:00+08:00" };
      return { dataUpdatedAt: "2026-12-04T10:00:00+08:00" };
    }
  });
  equal(result.lessons.map((lesson) => lesson.value), ["known", "resolved"]);
  equal(result.unresolvedCount, 1);
  equal(result.warnings, ["1 个课节无法确认结束时间，已跳过"]);
  equal(checked, ["resolved", "unresolved", "status-from-query"]);
});

test("月报日期核对最多并行四节课，并按完成数显示进度", async () => {
  const endedAt = "2026-12-03T10:00:00+08:00";
  const pending = new Map();
  const progress = [];
  const lessons = Array.from({ length: 6 }, (_, index) => (
    index === 2 ? { value: index, endedAt } : { value: index }
  ));
  const report = resolveCurrentMonthLessons({
    lessons, now: "2026-12-04T20:00:00+08:00",
    resolveLessonDate: ({ lessonOption }) => new Promise((resolve) => pending.set(lessonOption.value, resolve)),
    onProgress: ({ completed, total }) => progress.push([completed, total])
  });
  equal([...pending.keys()], [0, 1, 3, 4]);
  pending.get(4)({ endedAt });
  await Promise.resolve();
  await Promise.resolve();
  equal([...pending.keys()], [0, 1, 3, 4, 5]);
  for (const index of [5, 3, 1, 0]) pending.get(index)({ endedAt });
  equal((await report).lessons.map(({ value }) => value), [0, 1, 2, 3, 4, 5]);
  equal(progress, [[0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5]]);
});

test("本月考勤沿用常规查询判定并排除未来课节", () => {
  const lesson = { id: "lesson", name: "P79", endedAt: "2026-12-05T10:00:00+08:00" };
  const issue = buildIssues({
    camp: { id: "camp", name: "测试营期" }, lesson, includeAll: true,
    records: [{ studentId: "1", currentClassId: "A", attendanceAt: "09:00", completionRate: 0 }]
  })[0];
  const records = monthlyAttendanceRecords([
    issue,
    { ...issue, issueTypes: ["transfer", "homework"] },
    { ...issue, lessonEndedAt: "2026-12-13T10:00:00+08:00" },
    { ...issue, lessonEndedAt: "2026-11-30T10:00:00+08:00" },
    { ...issue, lessonEndedAt: "" }
  ], new Map([["A", "A班"]]), "2026-12-06T10:00:00+08:00");
  equal(records.map(({ studentId, className, lessonName, issueTypes }) => [studentId, className, lessonName, issueTypes]),
    [["1", "A班", "P79", ["absence", "transfer"]]]);
});

test("月报逐班排除未开课、开课中以及未来课节记录", () => {
  const records = [
    { studentId: "1", raw: { lessonStatus: { desc: "已下课" }, classEndTime: "2026-12-03 11:00:00" } },
    { studentId: "2", raw: { lessonStatusName: "未开课" } },
    { studentId: "3", raw: { lessonState: "开课中" } },
    { studentId: "4", raw: { classEndTime: "2026-12-05 20:00:00" } },
    { studentId: "5", raw: { lessonStartTime: "2026-12-05 19:00:00" } }
  ];
  const grouped = groupMonthlyRecordsByEndTime(records, { endedAt: "2026-12-03 10:00:00" }, "2026-12-04 20:00:00");
  equal([...grouped.entries()].map(([time, rows]) => [time, rows.map((row) => row.studentId)]), [["2026-12-03 11:00:00", ["1"]]]);
});

function concatBytes(parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}

function uint16(value) { const bytes = new Uint8Array(2); new DataView(bytes.buffer).setUint16(0, value, true); return bytes; }
function uint32(value) { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, value, true); return bytes; }

function storedZip(files) {
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let localOffset = 0;
  for (const [filename, content] of Object.entries(files)) {
    const name = encoder.encode(filename);
    const data = encoder.encode(content);
    const local = concatBytes([
      uint32(0x04034b50), uint16(20), uint16(0), uint16(0), uint16(0), uint16(0),
      uint32(0), uint32(data.length), uint32(data.length), uint16(name.length), uint16(0), name, data
    ]);
    const central = concatBytes([
      uint32(0x02014b50), uint16(20), uint16(20), uint16(0), uint16(0), uint16(0), uint16(0),
      uint32(0), uint32(data.length), uint32(data.length), uint16(name.length), uint16(0), uint16(0),
      uint16(0), uint16(0), uint32(0), uint32(localOffset), name
    ]);
    locals.push(local);
    centrals.push(central);
    localOffset += local.length;
  }
  const centralDirectory = concatBytes(centrals);
  const end = concatBytes([
    uint32(0x06054b50), uint16(0), uint16(0), uint16(centrals.length), uint16(centrals.length),
    uint32(centralDirectory.length), uint32(localOffset), uint16(0)
  ]);
  return concatBytes([...locals, centralDirectory, end]).buffer;
}

test("CSV 支持引号、逗号和 BOM", () => {
  equal(parseCsv('\uFEFF学员ID,学员姓名\n1,"张,三"\n'), [["学员ID", "学员姓名"], ["1", "张,三"]]);
});

test("名单校验拒绝重复 ID", () => {
  const result = validateRosterRows([
    ["学员ID", "原班级编号", "原上课时段"],
    ["100", "A", "周六 09:00"],
    ["100", "B", "周六 16:00"]
  ]);
  ok(result.errors.some((error) => error.includes("重复")));
});

test("名单校验生成标准记录", () => {
  const result = validateRosterRows([
    ["学员ID", "原班级编号", "原上课时段", "学员姓名"],
    ["100", "A", "周六 09:00", "小明"]
  ]);
  equal(result.records[0], { studentId: "100", studentName: "小明", homeClassId: "A", homeClassTime: "周六 09:00" });
});

test("XLSX 第一张工作表可解析", async () => {
  const workbook = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="名单" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet"/></Relationships>`;
  const sheet = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>学员ID</t></is></c><c r="B1" t="inlineStr"><is><t>原班级编号</t></is></c><c r="C1" t="inlineStr"><is><t>原上课时段</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>100</t></is></c><c r="B2" t="inlineStr"><is><t>A</t></is></c><c r="C2" t="inlineStr"><is><t>周六 09:00</t></is></c></row></sheetData></worksheet>`;
  const rows = await parseXlsx(storedZip({
    "xl/workbook.xml": workbook,
    "xl/_rels/workbook.xml.rels": rels,
    "xl/worksheets/sheet1.xml": sheet
  }));
  equal(rows[1], ["100", "A", "周六 09:00"]);
});

test("导出的 XLSX 保留中文、换行和文本格式的学员 ID", async () => {
  const blob = createXlsxWorkbook({
    headers: ["学生 ID", "学生名字", "课中作业"],
    rows: [["001961457066", "郑明翔", "OJ题：通过 1/5\n客观题：通过 1/1"]]
  });
  const rows = await parseXlsx(await blob.arrayBuffer());
  equal(rows, [
    ["学生 ID", "学生名字", "课中作业"],
    ["001961457066", "郑明翔", "OJ题：通过 1/5\n客观题：通过 1/1"]
  ]);
});

test("宽限期为上海时区次日 20:00", () => {
  equal(homeworkGraceDeadline("2026-07-19 09:00:00").toISOString(), "2026-07-20T12:00:00.000Z");
});

test("数据更新时间未过宽限期时不判异常", () => {
  equal(isLessonDue({ sessionEndedAt: "2026-07-19 09:00:00", dataUpdatedAt: "2026-07-20 19:59:59", now: "2026-07-20 20:01:00" }), false);
  equal(isLessonDue({ sessionEndedAt: "2026-07-19 09:00:00", dataUpdatedAt: "2026-07-20 20:00:00", now: "2026-07-20 20:00:00" }), true);
});

test("课次专属 updateTime 可反推上一课日", () => {
  const unixSeconds = Date.parse("2026-07-19T20:00:00+08:00") / 1000;
  equal(findDataUpdatedAt({ data: { updateTime: unixSeconds } }), unixSeconds);
  equal(inferLessonEndedAt(unixSeconds), "2026-07-18 12:00:00");
});

test("月份按课次时间计算并按最近月份排序", () => {
  const issues = [
    { id: "july", lessonEndedAt: "2026-07-18 10:00:00", dataUpdatedAt: "2026-07-20 20:00:00", issueTypes: [] },
    { id: "may", lessonEndedAt: "2026-05-10 10:00:00", dataUpdatedAt: "2026-05-11 20:00:00", issueTypes: [] },
    { id: "unknown", lessonEndedAt: "", dataUpdatedAt: "", issueTypes: [] }
  ];
  equal(issueMonthKey(issues[0]), "2026-07");
  equal(uniqueMonthOptions(issues).map((option) => option.value), ["2026-07", "2026-05", "unknown"]);
  equal(filterIssues(issues, { month: "2026-05" }).map((issue) => issue.id), ["may"]);
});

test("异常明细始终按最新课次倒序且缺失时间排在最后", () => {
  const issues = [
    { id: "old", lessonEndedAt: "2026-06-10 10:00:00" },
    { id: "unknown", lessonEndedAt: "" },
    { id: "new", lessonEndedAt: "2026-07-18 10:00:00" }
  ];
  equal(sortIssuesNewestFirst(issues).map((issue) => issue.id), ["new", "old", "unknown"]);
});

test("作业明细按学员 ID 数值倒序分组且组内课节最新优先", () => {
  const issues = [
    { id: "100-old", studentId: "100", lessonEndedAt: "2026-06-10 10:00:00" },
    { id: "20-new", studentId: "20", lessonEndedAt: "2026-07-18 10:00:00" },
    { id: "100-new", studentId: "100", lessonEndedAt: "2026-07-18 10:00:00" },
    { id: "20-old", studentId: "20", lessonEndedAt: "2026-06-10 10:00:00" },
    { id: "blank", studentId: "", lessonEndedAt: "2026-07-20 10:00:00" }
  ];
  equal(sortIssuesByStudentId(issues).map((issue) => issue.id), ["100-new", "100-old", "20-new", "20-old", "blank"]);
});

test("复制学员 ID 时去重并忽略空 ID", () => {
  equal(uniqueStudentIds([{ studentId: "100" }, { studentId: " 100 " }, { studentId: "200" }, { studentId: "" }]), ["100", "200"]);
});

test("姓名和 ID 支持多关键词及字符顺序模糊搜索", () => {
  const issues = [
    { id: "1", studentId: "1961457066", studentName: "郑明翔", issueTypes: [] },
    { id: "2", studentId: "1956932913", studentName: "罗忆岚", issueTypes: [] }
  ];
  equal(filterIssues(issues, { query: "郑翔" }).map((item) => item.id), ["1"]);
  equal(filterIssues(issues, { query: "郑明 7066" }).map((item) => item.id), ["1"]);
  equal(filterIssues(issues, { query: "32913" }).map((item) => item.id), ["2"]);
});

test("0/0 题型不算未完成", () => {
  equal(incompleteHomework([{ type: "创作题", submitted: 0, total: 0 }, { type: "OJ题", submitted: 1, total: 2 }]).map((item) => item.type), ["OJ题"]);
});

test("OJ 题看通过数，应用题和客观题只看完成数", () => {
  const items = [
    { type: "OJ题", submitted: 2, total: 2, passed: 1 },
    { type: "应用题", submitted: 2, total: 2, passed: 1.46 },
    { type: "应用题", submitted: 1, total: 2, passed: 1 },
    { type: "客观题", submitted: 2, total: 2, passed: 0 }
  ];
  equal(incompleteHomework(items).map((item) => item.type), ["OJ题", "应用题"]);
});

test("分类二次筛选中 OJ 看通过数，应用题和客观题只看完成数", () => {
  ok(hasCategoryWorkIssue([{ type: "OJ题", submitted: 5, total: 5, passed: 4 }]));
  ok(hasCategoryWorkIssue([{ type: "应用题", submitted: 1, total: 2, passed: 1 }]));
  equal(hasCategoryWorkIssue([{ type: "应用题", submitted: 2, total: 2, passed: 1.46 }]), false);
  ok(hasCategoryWorkIssue([{ type: "客观题", submitted: 0, total: 1, passed: 0 }]));
  equal(hasCategoryWorkIssue([{ type: "客观题", submitted: 1, total: 1, passed: 0 }]), false);
  equal(hasCategoryWorkIssue([{ type: "创作题", submitted: 0, total: 1, passed: 0 }]), false);
  equal(hasCategoryWorkIssue([{ type: "OJ题", submitted: 0, total: 0, passed: 0 }]), false);
});

test("同一记录可同时生成旷课、作业和调课", () => {
  const issues = buildIssues({
    roster: [{ campId: "C1", studentId: "100", homeClassId: "A", homeClassTime: "周六 09:00" }],
    records: [{ studentId: "100", studentName: "小明", currentClassId: "B", currentClassTime: "周六 16:00", transferStatus: "已完成", attendanceAt: "", homework: [{ type: "OJ题", submitted: 1, total: 2 }] }],
    overrides: {}, camp: { id: "C1", name: "营期" }, lesson: { id: "L1", name: "P1", endedAt: "2026-07-18 09:00:00" },
    dataUpdatedAt: "2026-07-20 20:00:00", now: "2026-07-20 21:00:00"
  });
  equal(issues[0].issueTypes, ["absence", "homework", "transfer"]);
});

test("课后作业和课后拓展可同时独立生成异常", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{
      studentId: "100",
      currentClassId: "A",
      attendanceAt: "已到课",
      homework: [{ type: "OJ题", submitted: 2, total: 2, passed: 1 }],
      extensions: [{ type: "OJ题", submitted: 3, total: 3, passed: 2 }]
    }],
    camp: { id: "C1" }, lesson: { id: "L1", endedAt: "2026-07-18 09:00:00" },
    dataUpdatedAt: "2026-07-20 20:00:00", now: "2026-07-20 21:00:00"
  });
  equal(issues[0].issueTypes, ["homework", "extension"]);
  equal(issues[0].incompleteHomework[0].passed, 1);
  equal(issues[0].incompleteExtensions[0].passed, 2);
});

test("课中作业异常可独立生成并筛选", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{
      studentId: "100",
      currentClassId: "A",
      attendanceAt: "已到课",
      inClassHomework: [{ type: "OJ题", submitted: 2, total: 3, passed: 1 }],
      homework: [{ type: "OJ题", submitted: 2, total: 2, passed: 2 }]
    }],
    camp: { id: "C1" },
    lesson: { id: "L1" },
    dataUpdatedAt: ""
  });
  equal(issues[0].issueTypes, ["inclass"]);
  equal(issues[0].incompleteInClassHomework[0].passed, 1);
  equal(filterIssues(issues, { type: "inclass" }).length, 1);
  equal(filterIssues(issues, { type: "homework" }).length, 0);
});

test("未到课和作业异常均立即判定", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{
      studentId: "100",
      currentClassId: "A",
      attendanceAt: "",
      homework: [{ type: "OJ题", submitted: 1, total: 2, passed: 1 }],
      extensions: [{ type: "客观题", submitted: 0, total: 1, passed: 0 }]
    }],
    camp: { id: "C1" },
    lesson: { id: "L1", endedAt: "2026-07-20 20:00:00" },
    dataUpdatedAt: "2026-07-21 08:39:00",
    now: "2026-07-21 09:04:00"
  });
  equal(issues[0].issueTypes, ["absence", "homework", "extension"]);
});

test("是否完课为 0% 时即使存在到课时间也判定旷课", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{ studentId: "100", currentClassId: "A", attendanceAt: "09:00", completionRate: 0, homework: [] }],
    camp: { id: "C1" },
    lesson: { id: "L1" },
    dataUpdatedAt: ""
  });
  equal(issues[0].issueTypes, ["absence"]);
});

test("有迟到记录不算旷课", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A", homeClassTime: "周六 09:00" }],
    records: [{ studentId: "100", currentClassId: "A", attendanceAt: "09:14 迟到", homework: [] }],
    camp: { id: "C1" }, lesson: { id: "L1", endedAt: "2026-07-18 09:00:00" },
    dataUpdatedAt: "2026-07-20 20:00:00", now: "2026-07-20 21:00:00"
  });
  equal(issues.length, 0);
});

test("作业明细可保留没有异常的正常学员", () => {
  const rows = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{
      studentId: "100",
      studentName: "小明",
      currentClassId: "A",
      attendanceAt: "已到课",
      inClassHomework: [{ type: "OJ题", submitted: 2, total: 2, passed: 2 }],
      homework: [{ type: "OJ题", submitted: 2, total: 2, passed: 2 }]
    }],
    camp: { id: "C1" },
    lesson: { id: "L1", name: "P1", endedAt: "2026-07-18 09:00:00" },
    dataUpdatedAt: "2026-07-20 20:00:00",
    now: "2026-07-20 21:00:00",
    includeAll: true
  });
  equal(rows.length, 1);
  equal(rows[0].issueTypes, []);
  equal(rows[0].inClassHomework[0].passed, 2);
});

test("正常状态的班级差异标为待确认", () => {
  const issues = buildIssues({
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{ studentId: "100", currentClassId: "B", transferStatus: "正常", attendanceAt: "已到课", homework: [] }],
    camp: { id: "C1" }, lesson: { id: "L1" }, dataUpdatedAt: ""
  });
  equal(issues[0].issueTypes, ["mismatch"]);
});

test("永久转班覆盖只影响生效课次及之后", () => {
  const common = {
    roster: [{ studentId: "100", homeClassId: "A" }],
    records: [{ studentId: "100", currentClassId: "B", transferStatus: "已完成", attendanceAt: "已到课", homework: [] }],
    overrides: { "C1:100": { classId: "B", effectiveAt: "2026-07-15 00:00:00" } },
    camp: { id: "C1" }, dataUpdatedAt: ""
  };
  equal(buildIssues({ ...common, lesson: { id: "old", endedAt: "2026-07-14 09:00:00" } }).length, 1);
  equal(buildIssues({ ...common, lesson: { id: "new", endedAt: "2026-07-16 09:00:00" } }).length, 0);
});

test("营期解析保留已结营并标记状态", () => {
  const camps = extractCamps({ data: [
    { campId: 1, campName: "在读", liveCampState: { name: "SERVICE", desc: "开营中" } },
    { campId: 2, campName: "结束", liveCampState: { name: "END", desc: "已结营" } }
  ] });
  equal(camps.map((camp) => camp.id), ["1", "2"]);
  equal(camps.map((camp) => camp.active), [true, false]);
});

test("课次解析兼容 lbkCourseId 和 lessonIds", () => {
  const lessons = extractLessons({ data: [{ lbkCourseId: 31, lbkCourseName: "P31", lessonIds: [901], endTime: "2026-07-18 10:00:00" }] });
  equal(lessons[0].requestFields.lessonIds, [901]);
  equal(lessons[0].name, "P31");
  equal(lessons[0].confirmedEndAt, "2026-07-18 10:00:00");
  const [notStarted] = extractLessons({ data: [{ lbkCourseId: 80, lbkCourseName: "P80", startTime: "2026-12-12 19:00:00", lessonStatus: { desc: "未开课" } }] });
  equal(notStarted.phase, "not-started");
  equal(notStarted.startsAt, "2026-12-12 19:00:00");
  equal(notStarted.confirmedEndAt, "");
});

test("默认只选择当前月最后一次已结束课次", () => {
  const jobs = [
    { lesson: { id: "previous", endedAt: "2026-06-30 10:00:00" } },
    { lesson: { id: "early", endedAt: "2026-07-05 10:00:00" } },
    { lesson: { id: "latest", endedAt: "2026-07-18 10:00:00" } },
    { lesson: { id: "future", endedAt: "2026-07-25 10:00:00" } }
  ];
  equal(selectLatestLessonJob(jobs, "2026-07-20 12:00:00").job.lesson.id, "latest");
});

test("当前月没有已结束课次时回退最近课次", () => {
  const jobs = [
    { lesson: { id: "older", endedAt: "2026-05-20 10:00:00" } },
    { lesson: { id: "recent", endedAt: "2026-06-28 10:00:00" } },
    { lesson: { id: "future", endedAt: "2026-07-25 10:00:00" } }
  ];
  const selection = selectLatestLessonJob(jobs, "2026-07-20 12:00:00");
  equal(selection.job.lesson.id, "recent");
  equal(selection.usedFallback, true);
});

test("课次缺少时间时使用工作台当前课次标识", () => {
  const jobs = [
    { lesson: { id: "51", name: "P51", endedAt: "", requestFields: { lbkCourseId: 51 } } },
    { lesson: { id: "53", name: "P53", endedAt: "", requestFields: { lbkCourseId: 53 } } }
  ];
  const selection = selectLatestLessonJob(jobs, "2026-07-20 12:00:00", { ids: ["53"], name: "" });
  equal(selection.job.lesson.id, "53");
  equal(selection.fallbackReason, "template");
});

test("班级时段从营期班级信息提取", () => {
  const schedules = extractClassSchedules({ data: { liveClassInfoBaseRespList: [{ classId: 7, className: "A班", classTimeDesc: "每周六 09:00" }] } });
  equal(schedules.get("A班"), "每周六 09:00");
});

test("营期班级可转换为级联选择项", () => {
  const classes = extractClasses({ data: { liveClassInfoBaseRespList: [
    { classId: 7, className: "A班", classTimeDesc: "每周六 09:00" },
    { classId: 8, className: "B班", classTimeDesc: "每周六 19:00" }
  ] } });
  equal(classes.map(({ id, name, time }) => ({ id, name, time })), [
    { id: "7", name: "A班", time: "每周六 09:00" },
    { id: "8", name: "B班", time: "每周六 19:00" }
  ]);
});

test("教学期精确作业字段可标准化", () => {
  const raw = {
    userId: 100, userName: "小明", className: "B班", attendFlag: 0, adjustmentState: 2,
    finishRate: "0%",
    creationAfterclassRightHomework: 0, creationAfterclassFinishHomework: 0, creationAfterclassAllHomework: 0,
    ojAfterclassRightHomework: 1, ojAfterclassFinishHomework: 1, ojAfterclassAllHomework: 2,
    ptAfterclassRightHomework: 0, ptAfterclassFinishHomework: 0, ptAfterclassAllHomework: 0
  };
  const record = normalizeStudentRecord(raw);
  equal(record.transferStatus, "已完成");
  equal(record.attendanceAt, "");
  equal(record.completionRate, 0);
  equal(normalizeCompletionRate({ lessonFinishRate: "89.1%" }), 89.1);
  equal(extractHomework(raw).find((item) => item.type === "OJ题"), { type: "OJ题", submitted: 1, total: 2, passed: 1 });
});

test("教学期课上作业字段与课后作业独立标准化", () => {
  const raw = {
    ojClassinRightHomework: 3,
    ojClassinFinishHomework: 4,
    ojClassinAllHomework: 5,
    ojAfterclassRightHomework: 1,
    ojAfterclassFinishHomework: 2,
    ojAfterclassAllHomework: 3
  };
  equal(extractInClassHomework(raw).find((item) => item.type === "OJ题"), { type: "OJ题", submitted: 4, total: 5, passed: 3 });
  equal(extractHomework(raw).find((item) => item.type === "OJ题"), { type: "OJ题", submitted: 2, total: 3, passed: 1 });
});

test("教学期课后拓展真实字段可独立标准化", () => {
  const raw = {
    creationAfterclassTzRightHomework: 0,
    creationAfterclassTzFinishHomework: 0,
    creationAfterclassTzAll: 0,
    ojAfterclassTzkRightHomework: 1,
    ojAfterclassTzkFinishHomework: 2,
    ojAfterclassTzkAll: 2,
    ptAfterclassTzkRightHomework: 3,
    ptAfterclassTzFinishHomework: 3,
    ptAfterclassTzkAll: 3
  };
  const extensions = extractExtensions(raw);
  equal(extensions.find((item) => item.type === "OJ题"), { type: "OJ题", submitted: 2, total: 2, passed: 1 });
  equal(incompleteHomework(extensions).map((item) => item.type), ["OJ题"]);
});

test("教学期应用题字段可在课中、课后和拓展中独立标准化", () => {
  const raw = {
    appClassinRightHomework: 1.5,
    appClassinFinishHomework: 2,
    appClassinAllHomework: 2,
    appAfterclassRightHomework: 1.46,
    appAfterclassFinishHomework: 2,
    appAfterclassAllHomework: 2,
    appAfterclassTzRightHomework: 1,
    appAfterclassTzFinishHomework: 1,
    appAfterclassTzAll: 1
  };
  equal(extractInClassHomework(raw).find((item) => item.type === "应用题"), { type: "应用题", submitted: 2, total: 2, passed: 1.5 });
  equal(extractHomework(raw).find((item) => item.type === "应用题"), { type: "应用题", submitted: 2, total: 2, passed: 1.46 });
  equal(extractExtensions(raw).find((item) => item.type === "应用题"), { type: "应用题", submitted: 1, total: 1, passed: 1 });
});

test("作业项目名和完成状态可标准化", () => {
  const homework = extractHomework({
    homeworkList: [
      { homeworkName: "作业1", finishStatus: 0 },
      { homeworkName: "拓展1", finishStatus: 1 }
    ]
  });
  equal(homework.map(({ type, submitted, total }) => ({ type, submitted, total })), [
    { type: "作业1", submitted: 0, total: 1 },
    { type: "拓展1", submitted: 1, total: 1 }
  ]);
  equal(incompleteHomework(homework).map((item) => item.type), ["作业1"]);
});

test("用户学情响应可自动生成学员和班级记录", () => {
  const page = extractStudentPage({ data: { records: [{ userId: 100, userName: "小明", className: "A班" }], total: 1 } });
  equal(page.records[0].studentId, "100");
  equal(page.records[0].currentClassId, "A班");
});

test("重新加载前会提交当前姓名或 ID 搜索条件", () => {
  const refreshedQueries = [];
  const ui = new AlertUI({ onRefresh: () => refreshedQueries.push(ui.state.filters.query) });
  ui.render = () => undefined;
  ui.queryDraft = "  凡叶  ";
  ui.handleClick({
    target: { closest: () => ({ dataset: { action: "refresh" } }) }
  });
  equal(ui.state.filters.query, "凡叶");
  equal(refreshedQueries, ["凡叶"]);
});

test("作业明细按学生合并并按课节倒序列出未完成课程", () => {
  const grouped = groupIssuesByStudent([
    {
      id: "c:p71:100:a",
      studentId: "100",
      studentName: "小明",
      lessonName: "P71-递归算法（二）",
      lessonEndedAt: "2026-12-01T10:00:00+08:00",
      issueTypes: ["homework"]
    },
    {
      id: "c:p72:100:a",
      studentId: "100",
      studentName: "小明",
      lessonName: "P72-综合练习（一）",
      lessonEndedAt: "2026-12-03T10:00:00+08:00",
      issueTypes: ["inclass", "extension"]
    },
    {
      id: "c:p70:200:a",
      studentId: "200",
      studentName: "小红",
      lessonName: "P70-递归算法（一）",
      lessonEndedAt: "2026-11-29T10:00:00+08:00",
      issueTypes: ["absence"]
    }
  ]);

  equal(grouped.map((student) => student.studentId), ["200", "100"]);
  equal(grouped[1].inclass.map((issue) => issue.lessonName), ["P72-综合练习（一）"]);
  equal(grouped[1].homework.map((issue) => issue.lessonName), ["P71-递归算法（二）"]);
  equal(grouped[1].extension.map((issue) => issue.lessonName), ["P72-综合练习（一）"]);
  equal(grouped[0].other.map((issue) => issue.lessonName), ["P70-递归算法（一）"]);
});

test("作业明细表合并学生信息并分层展示同一学生的多节课", () => {
  const ui = new AlertUI({ onIncludeExtensionChange: (includeExtension) => ui.update({ includeExtension }) });
  ui.mount();
  try {
    ui.update({
      catalog: {
        camps: [{ value: "c", label: "测试营期" }],
        classes: [{ value: '["c","a"]', crmId: "a", campId: "c", label: "测试班" }],
        lessons: []
      },
      selection: { campIds: ["c"], classIds: ['["c","a"]'], lessonIds: ["p71", "p72"] },
      meta: { refreshedAt: "2026-12-05T10:00:00.000Z" },
      issues: [
        {
          id: "c:p71:100:a",
          studentId: "100",
          studentName: "小明",
          campId: "c",
          currentClassId: "a",
          lessonName: "P71-递归算法（二）",
          lessonEndedAt: "2026-12-03T10:00:00+08:00",
          issueTypes: ["homework", "absence", "extension"],
          incompleteExtensions: [{ type: "OJ题", submitted: 0, passed: 0, total: 2 }],
          incompleteHomework: [{ type: "OJ题", submitted: 2, passed: 1, total: 3 }]
        },
        {
          id: "c:p72:100:a",
          studentId: "100",
          studentName: "小明",
          lessonName: "P72-综合练习（一）",
          lessonEndedAt: "2026-12-04T10:00:00+08:00",
          issueTypes: ["inclass", "transfer"],
          incompleteInClassHomework: [
            { type: "客观题", submitted: 1, passed: 1, total: 2 },
            { type: "OJ题", submitted: 0, passed: 0, total: 3 }
          ]
        }
      ]
    });
    ui.open();
    const extensionOption = ui.root.querySelector("[data-include-extension]");
    equal(extensionOption.checked, false);
    equal(ui.root.querySelector("[data-filter-type=extension], .crm-alert-summary__item--extension, .crm-alert-after-class-extension"), null);
    extensionOption.click();
    ok(ui.root.querySelector("[data-filter-type=extension]"));
    ok(ui.root.querySelector(".crm-alert-summary__item--extension"));
    const table = ui.root.querySelector(".crm-alert-student-table");
    const rows = table.querySelectorAll("tbody tr");
    equal(rows.length, 1);
    const cells = rows[0].querySelectorAll("td");
    equal(cells.length, 4);
    equal(cells[0].querySelector("strong").textContent, "小明");
    equal(cells[0].querySelector("small").textContent, "100");
    equal(cells[1].querySelector(".crm-alert-lesson-badge--transfer").textContent, "已调课");
    equal(cells[1].querySelector(".crm-alert-lesson-badge--absence").textContent, "旷课");
    equal(cells[2].querySelector("strong").textContent, "P72-综合练习（一）");
    equal([...cells[2].querySelectorAll(".crm-alert-monthly-work-type")].map((label) => label.textContent), ["客观题", "OJ"]);
    equal([...cells[2].querySelectorAll(".crm-alert-monthly-progress")].map((progress) => progress.textContent.trim()), ["1/2", "0/3"]);
    equal(getComputedStyle(cells[2].querySelector(".is-zero")).color, "rgb(239, 68, 68)");
    equal(getComputedStyle(cells[2].querySelector(".is-partial")).color, "rgb(245, 158, 11)");
    equal(cells[2].querySelector("time").textContent, "12/04");
    const lesson = cells[3].querySelector(".crm-alert-lesson-issue");
    equal(lesson.querySelector("strong").textContent, "P71-递归算法（二）");
    ok(lesson.title.includes("测试营期 / 测试班"));
    equal(lesson.querySelector("time").textContent, "12/03");
    ok(!lesson.textContent.includes("测试营期"));
    equal(lesson.querySelector(".crm-alert-monthly-work-type").textContent, "OJ");
    equal([...lesson.querySelector(".crm-alert-monthly-progress").children].map((part) => part.textContent).join(" "), "完成 2/3 · 通过 1/3");
    const extension = cells[3].querySelector(".crm-alert-after-class-extension");
    equal(extension.querySelector(".crm-alert-lesson-badge").textContent, "课后拓展");
    equal(extension.querySelector(".crm-alert-monthly-progress").textContent.trim(), "0/2");

    const header = table.querySelector("th");
    const region = table.closest(".crm-alert-student-table-wrap");
    const compact = matchMedia("(max-width: 720px)").matches;
    const scrollport = compact ? region : table.closest(".crm-alert-body");
    equal(header.textContent, "学生信息");
    equal([...table.querySelectorAll("th")].map((cell) => cell.textContent), ["学生信息", "调课/旷课课节", "课中作业", "课后作业"]);
    equal(getComputedStyle(header).position, "sticky");
    equal(getComputedStyle(header).textAlign, "left");
    equal(getComputedStyle(header).backgroundColor, "rgb(250, 250, 250)");
    ok([...cells].every((cell) => getComputedStyle(cell).verticalAlign === "top"));
    equal([getComputedStyle(cells[0]).paddingTop, getComputedStyle(cells[0]).paddingLeft], ["14px", "16px"]);
    equal([...table.tHead.rows[0].cells].map((cell) =>
      Math.round(cell.getBoundingClientRect().width / table.getBoundingClientRect().width * 100)), [16, 28, 28, 28]);
    const attendanceHeading = cells[1].querySelector(".crm-alert-monthly-lesson-heading");
    const attendanceName = attendanceHeading.querySelector("strong");
    const attendanceDate = attendanceHeading.querySelector("time");
    equal(getComputedStyle(attendanceHeading).flexWrap, "nowrap");
    equal(getComputedStyle(attendanceHeading).columnGap, "8px");
    equal(getComputedStyle(attendanceName).textOverflow, "ellipsis");
    equal(getComputedStyle(attendanceDate).flexShrink, "0");
    ok(Math.abs(attendanceName.getBoundingClientRect().top - attendanceDate.getBoundingClientRect().top) < 6);
    ok(attendanceHeading.parentElement.title.includes(attendanceName.textContent));
    equal(getComputedStyle(attendanceHeading.nextElementSibling).marginTop, "6px");
    equal(region.scrollWidth > region.clientWidth, compact && region.clientWidth < 690);
    const drawer = ui.root.querySelector(".crm-alert-drawer");
    const notes = drawer.querySelector(".crm-alert-notes");
    ok(notes.textContent.includes("最后刷新"));
    equal(notes.parentElement, drawer);
    ok(Math.abs(notes.getBoundingClientRect().bottom - drawer.getBoundingClientRect().bottom) <= 2, "短结果的刷新说明应贴合面板底部");
    for (let index = 0; index < 24; index += 1) table.tBodies[0].append(rows[0].cloneNode(true));
    scrollport.scrollTop = header.getBoundingClientRect().top - scrollport.getBoundingClientRect().top + 60;
    ok(Math.abs(header.getBoundingClientRect().top - scrollport.getBoundingClientRect().top) <= 2, "表头应固定在实际滚动区域顶部");
    ok(Math.abs(notes.getBoundingClientRect().bottom - drawer.getBoundingClientRect().bottom) <= 2, "滚动长列表时刷新说明仍应贴合面板底部");
    const filters = ui.root.querySelector(".crm-alert-filter-grid");
    equal(getComputedStyle(filters).gridTemplateColumns.split(" ").length, compact ? 2 : 4);
    ok(ui.root.querySelector('.crm-alert-filters [data-action="reset"]'));
    ok(ui.root.querySelector('.crm-alert-filters [data-action="refresh"]'));
    ok(ui.root.querySelector('.crm-alert-segments [data-copy-ids]'));
    ok(ui.root.querySelector('.crm-alert-segments [data-export-excel]'));
    equal(getComputedStyle(filters.querySelector('input[data-filter="query"]')).height, "36px");
    equal(getComputedStyle(ui.root.querySelector(".crm-alert-summary__item")).flexDirection, "row");
    if (compact && region.scrollWidth > region.clientWidth) {
      const offset = Math.min(60, region.scrollWidth - region.clientWidth);
      region.scrollLeft = offset;
      ui.renderActiveResults();
      equal(ui.root.querySelector(".crm-alert-student-table-wrap").scrollLeft, offset);
    }
  } finally {
    ui.triggerAnchorObserver?.disconnect();
    ui.root.remove();
  }
});

test("课堂月报仅显示当前班级的未提交学员和作业", () => {
  const classCode = "250101-4E709C20320";
  const missing = {
    studentId: "100",
    studentName: "未交学员",
    className: classCode,
    lessonName: "P71-递归算法（二）",
    category: "homework",
    workType: "OJ题",
    submitted: 0,
    passed: 0,
    total: 2,
    status: "unsubmitted"
  };
  const submitted = {
    ...missing,
    studentId: "101",
    studentName: "已交学员",
    submitted: 2,
    status: "unpassed"
  };
  const extension = { ...missing, studentId: "102", studentName: "拓展学员", category: "extension" };
  let reloads = 0;
  let closes = 0;
  const ui = new AlertUI({
    onOpen: () => ui.open(),
    onIncludeExtensionChange: (includeExtension) => ui.update({ monthlyReport: { includeExtension } }),
    onMonthlyReport: () => { reloads += 1; },
    onClose: () => { closes += 1; }
  }, { classroomMode: true });
  const toolbar = document.createElement("div");
  document.body.appendChild(toolbar);
  ui.mount();
  try {
    toolbar.appendChild(ui.trigger);
    equal(ui.trigger.textContent, "本月未交作业");
    equal(ui.trigger.getAttribute("aria-haspopup"), "dialog");
    ui.trigger.click();
    const drawer = ui.root.querySelector('[role="dialog"]');
    equal(drawer.getAttribute("aria-hidden"), "false");
    equal(getComputedStyle(drawer).visibility, "visible");
    ui.update({ monthlyReport: {
      classCode,
      meta: { generatedAt: "2026-12-15T03:00:00Z", lessonCount: 0, scannedStudentCount: 0 }
    } });
    ok(drawer.querySelector(".crm-alert-empty").textContent.includes("未查到本月已结束的课节"));
    ui.update({ monthlyReport: {
      meta: { generatedAt: "2026-12-15T03:00:00Z", lessonCount: 1, scannedStudentCount: 0 }
    } });
    ok(drawer.querySelector(".crm-alert-empty").textContent.includes("未读取到学员作业记录"));
    ui.update({
      monthlyReport: {
        classCode,
        filter: "all",
        rows: [missing, submitted, extension],
        meta: { monthLabel: "2026年12月", generatedAt: "2026-12-15T03:00:00Z", lessonCount: 1 }
      }
    });
    ok(drawer.querySelector(".crm-alert-monthly-caption").textContent.includes(classCode));
    equal(drawer.querySelectorAll("[data-monthly-history], [data-monthly-filter], [data-monthly-metric=unpassed], [data-action=monthly-report]").length, 0);
    equal([...drawer.querySelectorAll("[data-monthly-metric] strong")].map((metric) => metric.textContent), ["1", "1", "1"]);
    equal([...drawer.querySelectorAll("thead th")].map((cell) => cell.textContent), ["学生信息", "课中作业", "课后作业"]);
    equal(ui.visibleMonthlyRows().map((row) => row.studentId), ["100"]);
    ok(drawer.querySelector("tbody").textContent.includes("未交学员"));
    ok(!drawer.querySelector("tbody").textContent.includes("已交学员"));
    ok(!drawer.querySelector("tbody").textContent.includes("拓展学员"));
    equal(drawer.querySelector("[data-include-extension]").checked, false);
    drawer.querySelector("[data-include-extension]").click();
    equal(ui.visibleMonthlyRows().map(({ studentId }) => studentId), ["100", "102"]);
    ok(drawer.querySelector(".crm-alert-after-class-extension").textContent.includes("课后拓展"));
    drawer.querySelector("[data-include-extension]").click();
    equal(ui.visibleMonthlyRows().map(({ studentId }) => studentId), ["100"]);
    ok(drawer.querySelector("[data-copy-ids]"));
    ok(drawer.querySelector("[data-export-excel]"));
    const query = drawer.querySelector('[data-filter="query"]');
    query.value = "已交学员";
    query.dispatchEvent(new Event("input", { bubbles: true }));
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    equal(ui.visibleMonthlyRows(), []);
    ok(drawer.querySelector(".crm-alert-empty").textContent.includes("未找到未提交的作业"));
    drawer.querySelector('[data-action="monthly-reload"]').click();
    equal(reloads, 1);
    drawer.querySelector('[data-action="close"]').click();
    equal(closes, 1);
    equal(drawer.getAttribute("aria-hidden"), "true");
  } finally {
    toolbar.remove();
    ui.root.remove();
  }
});

test("本月报告按学生合并课节与题型并保留状态筛选", () => {
  let monthlyQueries = 0;
  let monthlyReturns = 0;
  const ui = new AlertUI({
    onOpen: () => ui.open(),
    onMonthlyReport: () => {
      monthlyQueries += 1;
      ui.update({ monthlyReport: { active: true } });
    },
    onMonthlyReportClose: () => {
      monthlyReturns += 1;
      ui.update({ monthlyReport: { active: false }, loading: false });
    }
  });
  const firstStudent = {
    studentId: "1001",
    studentName: "测试学员",
    campId: "camp-1",
    campName: "测试营期",
    classId: "class-a",
    className: "A班"
  };
  const firstLesson = {
    ...firstStudent,
    lessonId: "lesson-1",
    lessonName: "P1-基础练习",
    lessonEndedAt: "2026-12-03T10:00:00+08:00"
  };
  const afterClass = {
    ...firstLesson,
    category: "homework",
    categoryLabel: "课后作业",
    status: "unsubmitted",
    statusLabel: "未提交",
    submitted: 0,
    passed: 0,
    total: 2
  };
  ui.mount();
  ui.queryDraft = "常规查询姓名";
  ui.commitQueryFilter();
  const modeButton = ui.root.querySelector('.crm-alert-header [data-action="monthly-report"]');
  equal(modeButton.textContent, "本月未交作业");
  modeButton.click();
  equal(monthlyQueries, 1);
  equal(modeButton.textContent, "返回常规查询");
  equal(ui.root.querySelector('input[data-filter="query"]'), null);
  ui.update({
    monthlyReport: {
      active: true,
      filter: "unsubmitted",
      rows: [
        { ...afterClass, workType: "OJ题" },
        { ...afterClass, workType: "客观题", total: 3 },
        {
          ...afterClass,
          lessonId: "lesson-2",
          lessonName: "P2-综合练习",
          lessonEndedAt: "2026-12-04T10:00:00+08:00",
          category: "inclass",
          categoryLabel: "课中作业",
          workType: "OJ题",
          submitted: 2,
          passed: 1,
          total: 3
        },
        {
          ...firstLesson,
          category: "inclass",
          categoryLabel: "课中作业",
          workType: "创作题",
          status: "unpassed",
          statusLabel: "已提交未通过",
          submitted: 1,
          passed: 0,
          total: 1
        },
        {
          ...firstLesson,
          studentId: "1002",
          classId: "class-b",
          className: "B班",
          category: "inclass",
          categoryLabel: "课中作业",
          workType: "创作题",
          status: "unpassed",
          statusLabel: "已提交未通过",
          submitted: 1,
          passed: 0,
          total: 1
        }
      ],
      meta: {
        monthLabel: "2026年12月",
        generatedAt: "2026-12-04T12:00:00.000Z",
        campCount: 1,
        classCount: 2,
        lessonCount: 2,
        scannedStudentCount: 20,
        unsubmittedCount: 3,
        unpassedCount: 2,
        warnings: []
      },
      attendance: [
        { ...firstLesson, issueTypes: ["absence"] },
        { ...firstLesson, studentId: "1002", issueTypes: ["transfer"] },
        { ...firstLesson, studentId: "9999", issueTypes: ["absence"] }
      ]
    }
  });
  ok(ui.root.textContent.includes("测试学员"));
  equal(ui.visibleMonthlyRows().map((row) => row.studentId), ["1001", "1001", "1001"]);
  const monthlyFilters = ui.root.querySelector(".crm-alert-filters");
  equal(monthlyFilters.children.length, 0);
  equal(getComputedStyle(monthlyFilters).display, "none");
  const extensionOption = ui.root.querySelector(".crm-alert-segments [data-include-extension]");
  equal(extensionOption.checked, false);
  equal(extensionOption.closest("label").previousElementSibling.dataset.monthlyFilter, "all");
  ui.open();
  const table = ui.root.querySelector(".crm-alert-monthly-table");
  const header = table.querySelector("th");
  const row = table.tBodies[0].rows[0];
  equal(table.tBodies[0].rows.length, 1);
  equal(row.cells.length, 4);
  equal(row.cells[0].querySelector("strong").textContent, "测试学员");
  equal(row.cells[0].querySelector(".crm-alert-student-id").textContent, "1001");
  equal(row.cells[1].querySelector("strong").textContent, "P1-基础练习");
  equal(row.cells[1].querySelector(".crm-alert-lesson-badge--absence").textContent, "旷课");
  equal(row.cells[2].querySelector(".crm-alert-lesson-issue strong").textContent, "P2-综合练习");
  equal(row.cells[3].querySelectorAll(".crm-alert-lesson-issue").length, 1);
  equal(row.cells[3].querySelector(".crm-alert-lesson-issue strong").textContent, "P1-基础练习");
  const lesson = row.cells[3].querySelector(".crm-alert-lesson-issue");
  equal(lesson.querySelector("time").textContent, "12/03");
  ok(lesson.title.includes("测试营期 / A班"));
  ok(lesson.title.includes("12/03 10:00"));
  ok(!lesson.textContent.includes("测试营期"));
  ok(!lesson.textContent.includes("A班"));
  ok(!lesson.textContent.includes("10:00"));
  const badges = [...row.cells[3].querySelectorAll(".crm-alert-monthly-work-type")].map((badge) => badge.textContent);
  ok(badges.some((label) => label.includes("OJ")));
  ok(badges.some((label) => label.includes("客观题")));
  ok(row.cells[3].textContent.includes("0/2"));
  equal([...table.querySelectorAll("th")].map((cell) => cell.textContent), ["学生信息", "调课/旷课课节", "课中作业", "课后作业"]);
  const headerStyle = getComputedStyle(header);
  equal([headerStyle.position, headerStyle.top], ["sticky", "0px"]);
  equal([headerStyle.paddingTop, headerStyle.paddingLeft, headerStyle.backgroundColor], ["12px", "16px", "rgb(250, 250, 250)"]);
  equal([headerStyle.fontSize, headerStyle.fontWeight, headerStyle.color], ["13px", "600", "rgb(55, 65, 81)"]);
  equal(headerStyle.borderBottomColor, "rgb(240, 240, 240)");
  equal(Math.round(header.getBoundingClientRect().height), 44);
  const nameStyle = getComputedStyle(row.cells[0].querySelector("strong"));
  equal([nameStyle.fontSize, nameStyle.fontWeight, nameStyle.color, nameStyle.lineHeight], ["14px", "500", "rgb(17, 24, 39)", "20px"]);
  const idStyle = getComputedStyle(row.cells[0].querySelector(".crm-alert-student-id"));
  equal([idStyle.fontSize, idStyle.color, idStyle.marginTop], ["12px", "rgb(107, 114, 128)", "4px"]);
  equal([...table.tHead.rows[0].cells].map((cell) =>
    Math.round(cell.getBoundingClientRect().width / table.getBoundingClientRect().width * 100)), [16, 28, 28, 28]);
  equal(getComputedStyle(row.cells[1].querySelector(".crm-alert-monthly-lesson-heading")).flexWrap, "nowrap");
  const cellStyle = getComputedStyle(row.cells[0]);
  equal([cellStyle.paddingTop, cellStyle.paddingRight, cellStyle.paddingBottom, cellStyle.paddingLeft], ["14px", "16px", "14px", "16px"]);
  equal(getComputedStyle(table).tableLayout, "fixed");

  const region = table.closest(".crm-alert-student-table-wrap");
  const regionStyle = getComputedStyle(region);
  equal([regionStyle.borderTopWidth, regionStyle.borderTopColor, regionStyle.borderRadius], ["1px", "rgb(229, 231, 235)", "8px"]);
  const compact = matchMedia("(max-width: 720px)").matches;
  const scrollport = compact ? region : table.closest(".crm-alert-body");
  if (!compact) equal(region.scrollWidth, region.clientWidth);
  const horizontalOffset = Math.min(60, region.scrollWidth - region.clientWidth);
  const drawer = ui.root.querySelector(".crm-alert-drawer");
  const notes = drawer.querySelector(".crm-alert-notes");
  ok(notes.textContent.includes("生成时间"));
  equal(notes.parentElement, drawer);
  ok(Math.abs(notes.getBoundingClientRect().bottom - drawer.getBoundingClientRect().bottom) <= 2, "短月报的生成说明应贴合面板底部");
  for (let index = 0; index < 24; index += 1) table.tBodies[0].append(row.cloneNode(true));
  scrollport.scrollTop = header.getBoundingClientRect().top - scrollport.getBoundingClientRect().top + 60;
  ok(Math.abs(header.getBoundingClientRect().top - scrollport.getBoundingClientRect().top) <= 2, "月报表头应固定在实际滚动区域顶部");
  ok(Math.abs(notes.getBoundingClientRect().bottom - drawer.getBoundingClientRect().bottom) <= 2, "滚动月报时生成说明仍应贴合面板底部");

  // The CRM can load its own table styles after the extension.
  const hostStyle = document.createElement("style");
  hostStyle.textContent = `
    .crm-alert-monthly-table th, .crm-alert-monthly-table td { text-align: center; vertical-align: middle; }
  `;
  document.head.append(hostStyle);
  try {
    for (const cell of [...table.tHead.rows[0].cells, ...row.cells]) {
      equal([getComputedStyle(cell).textAlign, getComputedStyle(cell).verticalAlign], ["left", "top"]);
    }
  } finally {
    hostStyle.remove();
  }

  equal(ui.root.querySelector(".crm-alert-header__title").textContent.trim(), "作业统计");
  equal(ui.root.querySelector(".crm-alert-monthly-caption"), null);
  const summary = ui.root.querySelector(".crm-alert-summary");
  for (const section of [summary, ui.root.querySelector(".crm-alert-segments")]) {
    equal(getComputedStyle(section).marginBottom, "14px");
  }
  const metrics = [...summary.querySelectorAll("[data-monthly-metric]")];
  equal(metrics.map((metric) => getComputedStyle(metric.querySelector("strong")).color), [
    "rgb(15, 118, 110)", "rgb(239, 68, 68)", "rgb(217, 119, 6)", "rgb(71, 85, 105)"
  ]);
  for (const metric of metrics) {
    const style = getComputedStyle(metric);
    equal([style.borderLeftColor, style.backgroundColor, style.borderRadius], ["rgb(229, 231, 235)", "rgb(255, 255, 255)", "8px"]);
    equal([style.minHeight, style.paddingTop, style.paddingLeft], ["56px", "12px", "18px"]);
    const label = getComputedStyle(metric.querySelector("span"));
    equal([label.fontSize, label.color], ["13px", "rgb(107, 114, 128)"]);
    const number = getComputedStyle(metric.querySelector("strong"));
    equal([number.fontSize, number.fontWeight], ["22px", "700"]);
    equal(style.flexDirection, "row");
  }
  equal(getComputedStyle(modeButton).backgroundColor, "rgb(239, 246, 255)");
  for (const button of ui.root.querySelectorAll(".crm-alert-header button, .crm-alert-filters button, .crm-alert-segments button")) {
    const style = getComputedStyle(button);
    equal([style.height, style.borderRadius], ["36px", "6px"]);
  }
  for (const action of ["copy-ids", "export-excel"]) {
    const button = ui.root.querySelector(`[data-${action}]`);
    equal(getComputedStyle(button).justifyContent, "center");
    equal(button.querySelector(".crm-alert-action-icon").getAttribute("aria-hidden"), "true");
  }

  const lessonHeading = row.cells[3].querySelector(".crm-alert-monthly-lesson-heading");
  const lessonNameStyle = getComputedStyle(lessonHeading.querySelector("strong"));
  equal([lessonNameStyle.fontSize, lessonNameStyle.fontWeight, lessonNameStyle.color], ["14px", "500", "rgb(31, 41, 55)"]);
  const lessonDateStyle = getComputedStyle(lessonHeading.querySelector("time"));
  equal([lessonDateStyle.fontSize, lessonDateStyle.color, getComputedStyle(lessonHeading).columnGap], ["12px", "rgb(156, 163, 175)", "8px"]);
  const workType = row.cells[3].querySelector(".crm-alert-monthly-work-type");
  equal(workType.textContent, "OJ");
  const workTypeStyle = getComputedStyle(workType);
  equal([workTypeStyle.fontSize, workTypeStyle.color], ["12px", "rgb(107, 114, 128)"]);
  equal(getComputedStyle(workType.parentElement).marginTop, "6px");
  equal(table.querySelector(".crm-alert-monthly-status--unsubmitted"), null);
  const progress = row.cells[3].querySelector(".crm-alert-monthly-progress");
  equal(progress.textContent.trim(), "0/2");
  const zeroProgress = progress.querySelector("span");
  ok(zeroProgress.classList.contains("is-zero"));
  const zeroStyle = getComputedStyle(zeroProgress);
  equal([zeroStyle.fontSize, zeroStyle.fontWeight], ["13px", "700"]);
  ok(zeroStyle.fontFamily.includes("monospace"));
  const partialProgress = row.cells[2].querySelector(".crm-alert-monthly-progress");
  equal([...partialProgress.children].map((part) => part.textContent).join(" "), "完成 2/3 · 通过 1/3");
  equal(partialProgress.querySelectorAll(".is-partial").length, 2);
  equal(getComputedStyle(partialProgress.querySelector(".is-partial")).color, "rgb(245, 158, 11)");
  equal(zeroStyle.color, "rgb(239, 68, 68)");

  if (horizontalOffset > 0) region.scrollLeft = horizontalOffset;
  ui.renderActiveResults();
  if (horizontalOffset > 0) {
    equal(ui.root.querySelector(".crm-alert-student-table-wrap").scrollLeft, horizontalOffset);
  }
  ui.root.querySelector('[data-monthly-filter="unpassed"]').click();
  equal(ui.root.querySelector(".crm-alert-monthly-status--unpassed"), null);
  const differingProgress = ui.root.querySelector(".crm-alert-monthly-progress");
  equal([...differingProgress.children].map((part) => part.textContent).join(" "), "完成 1/1 · 通过 0/1");
  equal(ui.root.querySelectorAll(".crm-alert-monthly-table tbody tr").length, 2);
  const singleLessonRow = differingProgress.closest("tr");
  const singleLessonHeight = singleLessonRow.getBoundingClientRect().height;
  ok(singleLessonHeight >= 64 && singleLessonHeight <= 100, `单课节和考勤明细行高 ${singleLessonHeight}px`);
  const emptyCellStyle = getComputedStyle(singleLessonRow.querySelector(".crm-alert-cell-empty"));
  equal([emptyCellStyle.color, emptyCellStyle.fontSize], ["rgb(209, 213, 219)", "14px"]);
  equal(getComputedStyle(singleLessonRow.cells[0]).borderBottomColor, "rgb(240, 240, 240)");
  ok(!ui.root.querySelector(".crm-alert-monthly-table tbody").textContent.includes("P2-综合练习"));
  ui.root.querySelector('[data-monthly-filter="all"]').click();
  const allRows = [...ui.root.querySelectorAll(".crm-alert-monthly-table tbody tr")];
  equal(allRows.map((item) => item.querySelector(".crm-alert-student-id").textContent).sort(), ["1001", "1002"]);
  equal(allRows.find((item) => item.querySelector(".crm-alert-student-id").textContent === "1002")
    .cells[1].querySelector(".crm-alert-lesson-badge--transfer").textContent, "已调课");
  const firstStudentRow = allRows.find((item) => item.querySelector(".crm-alert-student-id").textContent === "1001");
  equal([...firstStudentRow.cells[2].querySelectorAll(".crm-alert-lesson-issue strong")].map((lesson) => lesson.textContent), ["P2-综合练习", "P1-基础练习"]);
  const unsubmittedBadge = firstStudentRow.querySelector(".crm-alert-monthly-status--unsubmitted");
  equal(unsubmittedBadge.textContent, "未提交");
  equal(getComputedStyle(unsubmittedBadge).backgroundColor, "rgb(254, 242, 242)");
  const unpassedBadge = firstStudentRow.querySelector(".crm-alert-monthly-status--unpassed");
  equal(unpassedBadge.textContent, "已提交未通过");
  equal(getComputedStyle(unpassedBadge).backgroundColor, "rgb(255, 247, 237)");
  equal(modeButton.textContent, "返回常规查询");
  modeButton.click();
  equal(monthlyReturns, 1);
  equal(modeButton.textContent, "本月未交作业");
  ok(ui.root.querySelector('[data-scope-menu="camp"]'));
  equal(ui.root.querySelector('input[data-filter="query"]').value, "常规查询姓名");
  equal(ui.state.filters.query, "常规查询姓名");
  modeButton.click();
  ui.update({ loading: true });
  equal(modeButton.textContent, "返回常规查询");
  modeButton.click();
  equal(monthlyQueries, 2);
  equal(monthlyReturns, 2);
  equal(modeButton.textContent, "本月未交作业");
  ok(ui.root.querySelector(".crm-alert-loading-mask").hidden);
  ui.triggerAnchorObserver?.disconnect();
  ui.root.remove();
});

test("扩展模块均可加载", async () => {
  const modules = await Promise.all([
    import("../src/app.js"),
    import("../src/ui.js"),
    import("../src/storage.js"),
    import("../src/selection-inverter.js"),
    import("../src/xlsx-exporter.js")
  ]);
  ok(modules.every(Boolean));
});

test("多营期查询按所属营期传课节，并去除重复教学记录", async () => {
  const scopes = [
    {campId: "A", campName: "A营期", classIds: ["1", "2"], classes: [{value:"1",label:"一班"}, {value:"2",label:"二班"}, {value:"3",label:"三班"}], lessonIds: ["L"], lessons: [{value:"L",label:"A课节"}]},
    {campId: "B", campName: "B营期", classIds: ["1", "2"], classes: [{value:"1",label:"一班"}, {value:"2",label:"二班"}], lessonIds: ["L"], lessons: [{value:"L",label:"B课节"}]}
  ];
  const calls = [];
  const report = await querySelectedScopes({ scopes }, {
    queryClass: async ({ campId, classId, lessonIds }) => {
      calls.push([campId, classId, lessonIds]);
      return { issues: [{id:"A:L:100:1",currentClassId:"1",studentId:"100"}] };
    },
    queryCamp: async ({ campId, lessonOptions }) => {
      calls.push([campId, "all", lessonOptions.map(({ label }) => label)]);
      return { issues: [{id:"B:L:100:1",currentClassId:"1",studentId:"100"}] };
    }
  });
  equal(calls, [["A","1",["L"]],["A","2",["L"]],["B","all",["B课节"]]]);
  equal(report.issues.map(({ id }) => id), ["A:L:100:1","B:L:100:1"]);
  equal(report.issues[0].queryClassNames, ["一班","二班"]);
  equal(uniqueStudentIds(report.issues), ["100"]);
});

test("多班级作业筛选保留 CRM 原查询方式并报告部分失败", async () => {
  const classes = [{ value: "A", label: "甲班" }, { value: "B", label: "乙班" }];
  const lessons = [{ value: "L", label: "课节" }];
  const calls = [];
  const result = await querySelectedScopes({
    scopes: [{ campId: "c", campName: "本营期", classes, classIds: ["A", "B"], lessons, lessonIds: ["L"] }],
    categoryType: "homework"
  }, {
    queryCategory: async ({ campId, classId, lessonOptions, categoryType }) => {
      calls.push([campId, classId, lessonOptions[0].value, categoryType]);
      if (classId === "B") throw new Error("查询超时");
      return { issues: [] };
    }
  });
  equal(calls, [["c","A","L","homework"],["c","B","L","homework"]]);
  equal(result.meta.warnings, ["本营期 · 乙班：查询超时"]);
  equal(result.issues, []);
});

test("班级下拉按营期分组，分组全选提交正确的班级", () => {
  const submitted = [];
  const ui = new AlertUI({ onClassChange: (ids) => submitted.push(ids) });
  ui.mount();
  try {
    ui.open();
    ui.update({
      catalog: {
        camps: [{ value:"A", label:"A营期" }, { value:"B", label:"B营期" }],
        classes: [
          { value:'["A","1"]', campId:"A", campLabel:"A营期", label:"一班" },
          { value:'["A","2"]', campId:"A", campLabel:"A营期", label:"二班" },
          { value:'["B","1"]', campId:"B", campLabel:"B营期", label:"一班" }
        ]
      },
      selection: { campIds:["A","B"], classIds:[], lessonIds:[] }
    });
    ui.root.querySelector('[data-scope-menu="class"]').click();
    const groups = [...ui.root.querySelectorAll(".crm-alert-multi-select__group")];
    equal(groups.map((group) => group.getAttribute("aria-label")), ["A营期", "B营期"]);
    groups[1].querySelector("[data-scope-group]").click();
    ok(ui.root.querySelector("[data-scope-all]").indeterminate);
    ui.root.querySelector("[data-scope-apply]").click();
    equal(submitted, [['["B","1"]']]);
    ok(!ui.root.querySelector(".crm-alert-multi-select__menu"));
  } finally {
    ui.triggerAnchorObserver?.disconnect();
    ui.root.remove();
  }
});

test("常规查询默认排除仅有拓展异常的记录", async () => {
  const scopes = [{
    campId: "c", campName: "测试营期", classIds: ["a"], classes: [{ value: "a", label: "A班" }],
    lessonIds: ["l"], lessons: [{ value: "l", label: "P1" }]
  }];
  const entries = [
    { id: "1", studentId: "1", issueTypes: ["extension"] },
    { id: "2", studentId: "2", issueTypes: ["absence", "extension"], extensions: [{ type: "OJ题" }] },
    { id: "3", studentId: "3", issueTypes: [] }
  ];
  const sources = { queryClass: async () => ({ issues: entries }) };
  const defaultReport = await querySelectedScopes({ scopes }, sources);
  equal(defaultReport.issues.map(({ studentId, issueTypes }) => [studentId, issueTypes]),
    [["2", ["absence"]], ["3", []]]);
  equal(defaultReport.issues[0].extensions, []);
  const enabledReport = await querySelectedScopes({ scopes, includeExtension: true }, sources);
  equal(enabledReport.issues.map(({ studentId, issueTypes }) => [studentId, issueTypes]),
    entries.map(({ studentId, issueTypes }) => [studentId, issueTypes]));
});

test("课堂入口识别当前顶栏班级编码", () => {
  const header = document.createElement("header");
  header.style.cssText = "position:fixed;top:0;left:0;right:0;height:52px;display:flex;align-items:center;gap:12px";
  header.innerHTML = '<span>250418–4E709C20320</span><span>班级登录人数：19/21</span><span>开课时间：2026-12-06 09:00</span><div style="margin-left:auto"><img style="width:24px;height:24px" alt=""><span>教师</span></div>';
  document.body.prepend(header);
  try {
    ok(isClassroomBoard("https://space-teacher.codemao.cn/classin/board?classId=3429"));
    ok(!isClassroomBoard("https://space-teacher.codemao.cn/classin/board-other?classId=3429"));
    ok(!isClassroomBoard("https://example.com/classin/board"));
    equal(classroomClassCode("3429"), "");
    equal(findClassroomToolbar()?.classCode, "250418-4E709C20320");
    equal(findClassroomToolbar()?.account, header.lastElementChild);
  } finally {
    header.remove();
  }
});

test("课堂月报只请求当前班级的本月已结束课节并排除拓展", async () => {
  const code = "250418-4E709C20320";
  const lesson = { value: "ended", endedAt: "2026-12-01T10:00:00+08:00" };
  const classOption = { value: "crm-class-a", label: "A班", aliases: [code] };
  const unsubmitted = { type: "OJ题", submitted: 0, passed: 0, total: 2 };
  const baseIssue = {
    id: "issue", studentId: "101", studentName: "测试学员", campId: "camp", lessonId: lesson.value,
    lessonName: "练习", lessonEndedAt: lesson.endedAt, currentClassId: code,
    inClassHomework: [unsubmitted], homework: [{ ...unsubmitted, submitted: 2 }], extensions: [unsubmitted]
  };
  const result = await buildClassMonthlyHomeworkReport({
    classCode: code,
    now: new Date("2026-12-06T11:00:00+08:00")
  }, {
    listCamps: async () => ({ camps: [{ value: "other", label: "另一营期" }, { value: "camp", label: "250418-4" }] }),
    listClasses: async (campId) => {
      equal(campId, "camp");
      return { classes: [{ value: "other-class", label: code + "1" }, classOption] };
    },
    listLessons: async (campId, options) => {
      equal(campId, "camp");
      equal(options, { endedLessonsOnly: true });
      return { lessons: [{ ...lesson, phase: "in-progress" }, { value: "past", endedAt: "2026-11-30T23:59:00+08:00" },
        { value: "current", endedAt: "2026-12-06T10:30:00+08:00", phase: "in-progress" }] };
    },
    resolveLessonDate: async (options) => {
      equal(options.classId, classOption.value);
      if (options.lessonOption.value === lesson.value) return { phase: "ended", startsAt: lesson.endedAt };
      equal(options.lessonOption.value, "current");
      return { phase: "in-progress", startsAt: "2026-12-06T09:00:00+08:00" };
    },
    collectClassIssues: async (options) => {
      equal(options.classOption.value, classOption.value);
      equal(options.lessonOptions.map(({ value }) => value), [lesson.value]);
      equal(options.lessonOptions[0].endedAt, lesson.endedAt);
      return { issues: [baseIssue, { ...baseIssue, studentId: "102", currentClassId: code + "1" }] };
    }
  });
  equal(result.rows.map(({ studentId, category, status }) => [studentId, category, status]), [["101", "inclass", "unsubmitted"]]);
  equal(result.meta.classCode, code);
  equal(result.meta.lessonCount, 1);
});

test("课堂月报复用已有 CRM 标签页，跳过未就绪的工作台", async () => {
  const calls = [];
  const code = "250418-4E709C20320";
  const result = { rows: [], meta: { classCode: code } };
  const browser = {
    tabs: {
      query: async ({ url }) => {
        equal(url, "https://sk-crm.codemao.cn/*");
        return [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }];
      }
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        calls.push(target.tabId);
        equal(args, [code, true]);
        return [{ result: target.tabId === 20
          ? { ok: false, needsWorkbarData: true, error: "教学期未就绪" }
          : { ok: true, result } }];
      }
    }
  };
  equal(await requestCrmReport(code, { windowId: 1, openerTabId: 20 }, browser, true), { ok: true, result });
  equal(calls, [20, 10]);
  const missing = await requestCrmReport(code, { windowId: 1 }, { tabs: { query: async () => [] } });
  ok(!missing.ok && missing.error.includes("未找到 CRM 工作台"));
});

test("Manifest V3 配置有效且权限收敛", async () => {
  const manifest = await fetch("../manifest.json").then((response) => response.json());
  equal(manifest.manifest_version, 3);
  equal(manifest.version, "1.6.6");
  equal(manifest.permissions, ["storage", "scripting"]);
  equal(manifest.background, { service_worker: "src/classroom-relay.js", type: "module" });
  equal(manifest.content_scripts.find((script) => script.js.includes("src/classroom-content.js")).matches,
    ["https://space-teacher.codemao.cn/classin/board*"]);
  equal(manifest.host_permissions, [
    "https://sk-crm.codemao.cn/*",
    "https://api-live-class-crm.codemao.cn/*"
  ]);
});

test("页面脚本语法有效", async () => {
  for (const path of ["../src/page-bridge.js", "../src/content.js", "../src/classroom-content.js"]) {
    const source = await fetch(path).then((response) => response.text());
    ok(new Function(source));
  }
});

test("作业分类使用 CRM 未全部答对筛选字段", async () => {
  const adapterSource = await fetch("../src/crm-adapter.js").then((response) => response.text());
  equal(
    ["inClassHomeworkFilterTypes", "afterClassHomeworkFilterTypes", "afterClassTzHomeworkFilterTypes"]
      .every((field) => adapterSource.includes(field)),
    true
  );
  ok(adapterSource.includes("[2, 3, 4, 5]"));
  ok(!adapterSource.includes("quicklyOperate"));
});

test("表头复选框三步选择逻辑不创建额外按钮", async () => {
  const source = await fetch("../src/selection-inverter.js").then((response) => response.text());
  ok(source.includes("stage === 0"));
  ok(source.includes("stage === 1"));
  ok(source.includes("cycles.delete(table)"));
  ok(!source.includes("createElement(\"button\")"));
});

async function run() {
  const output = document.querySelector("#results");
  let passed = 0;
  for (const current of tests) {
    const item = document.createElement("li");
    try {
      await current.callback();
      item.className = "pass";
      item.textContent = `通过：${current.name}`;
      passed += 1;
    } catch (error) {
      item.className = "fail";
      item.textContent = `失败：${current.name} — ${error.message}`;
    }
    output.appendChild(item);
  }
  const failed = tests.length - passed;
  const summary = document.querySelector("#summary");
  summary.textContent = `${passed}/${tests.length} 通过${failed ? `，${failed} 失败` : ""}`;
  summary.dataset.passed = String(passed);
  summary.dataset.failed = String(failed);
  document.title = failed ? `FAIL ${failed} - CRM 扩展测试` : `PASS ${passed} - CRM 扩展测试`;
}

run();
