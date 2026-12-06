export const CLASSROOM_REQUEST = "crm-alert:classroom-monthly-report";
export const CRM_REPORT_REQUEST = "crm-alert:classroom-monthly-report-from-crm";

export function classroomClassCode(value) {
  const code = String(value ?? "").trim().toUpperCase().replace(/[‐‑–—−]/g, "-");
  return /^\d{4,8}-[A-Z0-9][A-Z0-9-]{4,23}$/.test(code) ? code : "";
}

export function isClassroomBoard(address) {
  try {
    const url = new URL(address);
    return url.origin === "https://space-teacher.codemao.cn" && /^\/classin\/board\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

export function findClassroomToolbar(doc = document) {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue.includes("班级登录人数")) continue;
    for (let header = node.parentElement; header && header !== doc.body; header = header.parentElement) {
      const box = header.getBoundingClientRect();
      if (box.top > 140 || box.height > 145) break;
      const text = header.textContent || "";
      if (!text.includes("开课时间")) continue;
      const classCode = classroomClassCode(text.match(/(?<![A-Z0-9])\d{4,8}[-‐‑–—−][0-9A-Z-]{5,24}/i)?.[0]);
      if (!classCode || !box.height) continue;
      const avatar = [...header.querySelectorAll("img")].find((img) => {
        const image = img.getBoundingClientRect();
        return image.width > 0 && image.left > box.right - 200;
      });
      if (!avatar && box.width < doc.documentElement.clientWidth * 0.75) continue;
      let account = avatar;
      if (account) {
        while (account.parentElement && account.parentElement !== header &&
          account.parentElement.getBoundingClientRect().width < 220) {
          account = account.parentElement;
        }
      }
      return { classCode, box, account };
    }
  }
  return null;
}
