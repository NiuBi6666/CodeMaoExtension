import { CRM_REPORT_REQUEST, classroomClassCode } from "./classroom-context.js";
import { buildClassMonthlyHomeworkReport } from "./monthly-report.js";

export function registerClassroomReportSource() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== CRM_REPORT_REQUEST || sender.id !== chrome.runtime.id || sender.tab) return;
    const classCode = classroomClassCode(message.classCode);
    if (!classCode) {
      sendResponse({ ok: false, error: "当前课堂未识别到有效班级编码。" });
      return;
    }
    buildClassMonthlyHomeworkReport({ classCode }).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: error?.message || "当前班级作业查询失败，请重试。" })
    );
    return true;
  });
}
