/** 保留失败原因，不写出报告正文。原生与网页都不可用时由页面展示手动复制窗口。 */
function reason(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 240);
}

export function copyViaSelection(text: string): void {
  const field = document.createElement("textarea");
  field.value = text; field.readOnly = true;
  field.setAttribute("aria-label", "诊断报告临时复制区");
  // iOS 不允许从 display:none 的文本框复制；固定到可视区域但透明。
  Object.assign(field.style, { position: "fixed", left: "0", top: "0", width: "1px", height: "1px", opacity: "0", fontSize: "16px" });
  const previous = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  document.body.append(field);
  try {
    field.focus({ preventScroll: true }); field.select(); field.setSelectionRange(0, field.value.length);
    if (typeof document.execCommand !== "function" || !document.execCommand("copy")) throw new Error("系统拒绝选取复制");
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    selection?.removeAllRanges(); for (const range of ranges) selection?.addRange(range);
  }
}

export async function copyDiagnosticText(text: string, adapters: {
  nativeCopy?: (text: string) => Promise<void>;
  webCopy?: (text: string) => Promise<void>;
  selectionCopy?: (text: string) => void;
} = {}): Promise<"native" | "web" | "selection"> {
  if (!text.trim()) throw new Error("报告为空，无法复制");
  const errors: string[] = [];
  if (adapters.nativeCopy) {
    try { await adapters.nativeCopy(text); return "native"; } catch (e) { errors.push("原生复制 " + reason(e)); }
  }
  try {
    const web = adapters.webCopy || ((value: string) => {
      if (!navigator.clipboard?.writeText) return Promise.reject(new Error("网页剪贴板不可用"));
      return navigator.clipboard.writeText(value);
    });
    await web(text); return "web";
  } catch (e) { errors.push("网页复制 " + reason(e)); }
  try { (adapters.selectionCopy || copyViaSelection)(text); return "selection"; }
  catch (e) { errors.push("选取复制 " + reason(e)); }
  throw new Error(errors.join("；"));
}

/** 浏览器预览/非 iOS 平台备用下载。只说明发起下载，不宣称文件已保存。 */
export function downloadDiagnosticText(text: string, filename: string): void {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url; link.download = filename;
  document.body.append(link);
  try { link.click(); } finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60000); }
}

export async function exportDiagnosticText(text: string, filename: string, adapters: {
  nativeExport?: (text: string, filename: string) => Promise<string>;
  download?: (text: string, filename: string) => void;
} = {}): Promise<"share-presented" | "download-started"> {
  if (!text.trim()) throw new Error("报告为空，无法导出");
  if (adapters.nativeExport) {
    const status = await adapters.nativeExport(text, filename);
    if (status !== "shared") throw new Error("系统未打开日志分享面板");
    return "share-presented";
  }
  (adapters.download || downloadDiagnosticText)(text, filename);
  return "download-started";
}
