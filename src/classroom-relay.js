import { CLASSROOM_REQUEST, classroomClassCode, isClassroomBoard } from "./classroom-context.js";

// Chrome runs this function in the selected CRM tab's isolated extension world.
async function readReportInCrm(classCode, includeExtension) {
  if (location.origin !== "https://sk-crm.codemao.cn") return null;
  try {
    const { buildClassMonthlyHomeworkReport } = await import(chrome.runtime.getURL("src/monthly-report.js"));
    const result = await buildClassMonthlyHomeworkReport({ classCode, includeExtension });
    return { ok: true, result };
  } catch (error) {
    const message = error?.message || "读取当前班级作业失败。";
    if (/无法识别当前教师|未读取到营期|尚未初始化|CRM 页面响应超时/.test(message)) {
      return { ok: false, needsWorkbarData: true, error: "CRM 工作台还未准备好作业查询数据。请在工作台打开「教学期」，等列表出现后重试。" };
    }
    return { ok: false, error: message };
  }
}

export async function requestCrmReport(classCode, sourceTab, browser = chrome, includeExtension = false) {
  const tabs = await browser.tabs.query({ url: "https://sk-crm.codemao.cn/*" });
  if (!tabs.length) return { ok: false, error: "当前 Chrome 窗口组中未找到 CRM 工作台。请在同一个 Chrome 用户下打开工作台，再重新查询。" };
  const priority = (tab) => tab.id === sourceTab.openerTabId ? 0 : tab.windowId === sourceTab.windowId ? 1 : 2;
  tabs.sort((a, b) => priority(a) - priority(b));
  let unavailable;
  for (const tab of tabs) {
    try {
      const [{ result } = {}] = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        func: readReportInCrm,
        args: [classCode, includeExtension]
      });
      if (result?.needsWorkbarData) unavailable = result;
      else if (typeof result?.ok === "boolean") return result;
    } catch {
      // The tab may have navigated or closed while the report was requested.
    }
  }
  return unavailable || { ok: false, error: "课堂弹窗暂时无法访问 CRM 工作台标签页。请确认 Chrome 已允许扩展访问 sk-crm.codemao.cn，再重新查询。" };
}

globalThis.chrome?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (message?.type !== CLASSROOM_REQUEST || sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.tab || !isClassroomBoard(sender.url)) return;
  const classCode = classroomClassCode(message.classCode);
  if (!classCode) {
    sendResponse({ ok: false, error: "当前课堂未识别到有效班级编码。" });
    return;
  }
  requestCrmReport(classCode, sender.tab, chrome, message.includeExtension === true).then(sendResponse, () =>
    sendResponse({ ok: false, error: "无法连接 CRM 工作台，请刷新工作台后重试。" })
  );
  return true;
});
