import { CLASSROOM_REQUEST, findClassroomToolbar, isClassroomBoard } from "./classroom-context.js";
import { AlertUI } from "./ui.js";

export function startClassroomReport() {
  if (!isClassroomBoard(location.href)) return;
  let toolbar;
  let frame = 0;
  let generation = 0;
  const blank = (classCode = "") => ({ classCode, rows: [], meta: {} });
  const ui = new AlertUI({
    onOpen: () => {
      ui.open();
      loadReport();
    },
    onMonthlyReport: () => loadReport(ui.state.monthlyReport.includeExtension),
    onIncludeExtensionChange: (checked) => loadReport(checked),
    onClose: () => {
      generation += 1;
      ui.update({ monthlyReport: { ...blank(), includeExtension: false }, loading: false, error: "", progress: "" });
    }
  }, { classroomMode: true });
  ui.mount();

  async function loadReport(includeExtension = false) {
    if (!toolbar?.classCode || ui.state.loading) return;
    const { classCode } = toolbar;
    const current = ++generation;
    ui.update({ monthlyReport: { ...blank(classCode), includeExtension }, loading: true, error: "", progress: "正在读取当前班级本月作业…" });
    try {
      const response = await chrome.runtime.sendMessage({ type: CLASSROOM_REQUEST, classCode, includeExtension });
      if (current !== generation || toolbar?.classCode !== classCode) return;
      if (!response?.ok) throw new Error(response?.error || "当前班级作业查询失败，请重试。");
      const { rows, meta } = response.result;
      ui.update({ monthlyReport: { classCode, rows, meta }, loading: false, progress: "" });
    } catch (error) {
      if (current !== generation) return;
      ui.update({ loading: false, progress: "", error: error?.message || "当前班级作业查询失败，请重试。" });
    }
  }

  function anchor() {
    frame = 0;
    const next = isClassroomBoard(location.href) ? findClassroomToolbar() : null;
    const switched = toolbar?.classCode !== next?.classCode;
    toolbar = next;
    if (switched && ui.state.open) ui.close();
    if (!next) {
      if (ui.trigger.parentElement !== ui.root) ui.root.prepend(ui.trigger);
      return;
    }
    const account = next.account;
    const parentLayout = account && getComputedStyle(account.parentElement).display;
    if (parentLayout === "flex" || parentLayout === "inline-flex") {
      if (ui.trigger.nextElementSibling !== account) account.before(ui.trigger);
      if (ui.trigger.style.position) ui.trigger.removeAttribute("style");
    } else {
      if (ui.trigger.parentElement !== document.body) document.body.appendChild(ui.trigger);
      const accountLeft = account?.getBoundingClientRect().left ?? next.box.right - 118;
      ui.trigger.style.position = "fixed";
      ui.trigger.style.zIndex = "1000";
      ui.trigger.style.right = Math.max(0, document.documentElement.clientWidth - accountLeft) + "px";
      ui.trigger.style.top = Math.max(0, next.box.top + (next.box.height - 32) / 2) + "px";
    }
  }

  function scheduleAnchor() {
    if (!frame) frame = requestAnimationFrame(anchor);
  }

  const observer = new MutationObserver((mutations) => {
    if (mutations.some(({ target }) => !ui.root.contains(target))) scheduleAnchor();
  });
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  window.addEventListener("resize", scheduleAnchor);
  window.addEventListener("popstate", scheduleAnchor);
  anchor();
}
