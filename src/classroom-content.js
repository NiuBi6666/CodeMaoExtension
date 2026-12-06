(async () => {
  try {
    const { startClassroomReport } = await import(chrome.runtime.getURL("src/classroom.js"));
    startClassroomReport();
  } catch (error) {
    console.error("课堂作业助手启动失败", error);
  }
})();
