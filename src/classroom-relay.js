import { CLASSROOM_REQUEST, CRM_REPORT_REQUEST, classroomClassCode, isClassroomBoard } from "./classroom-context.js";

async function requestCrmReport(classCode, sourceTab) {
  const tabs = await chrome.tabs.query({ url: "https://sk-crm.codemao.cn/*" });
  const priority = (tab) => tab.id === sourceTab.openerTabId ? 0 : tab.windowId === sourceTab.windowId ? 1 : 2;
  tabs.sort((a, b) => priority(a) - priority(b));
  for (const tab of tabs) {
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: CRM_REPORT_REQUEST, classCode });
      if (typeof response?.ok === "boolean") return response;
    } catch {
      // An existing tab may need to be refreshed after the extension is reloaded.
    }
  }
  return { ok: false, error: "请打开并刷新已登录的 CRM 工作台，再点击“重新查询本月”。" };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== CLASSROOM_REQUEST || sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.tab || !isClassroomBoard(sender.url)) return;
  const classCode = classroomClassCode(message.classCode);
  if (!classCode) {
    sendResponse({ ok: false, error: "当前课堂未识别到有效班级编码。" });
    return;
  }
  requestCrmReport(classCode, sender.tab).then(sendResponse, () =>
    sendResponse({ ok: false, error: "无法连接 CRM 工作台，请刷新工作台后重试。" })
  );
  return true;
});
