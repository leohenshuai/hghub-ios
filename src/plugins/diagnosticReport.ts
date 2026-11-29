export type DiagnosticEvent = { at: number; kind: "call" | "event" | "media"; plugin: string; name?: string; version?: string; method?: string; ms?: number; ok?: boolean; code?: string; message?: string; level?: string; params?: Record<string, unknown>; warnings?: number; status?: number; contentType?: string; range?: string };
export type DiagnosticLog = { at: number; level: string; text: string; requestId?: string; dropped?: number };
export type DiagnosticMethod = { method: string; calls: number; errors: number; avgMs: number; maxMs: number; setupMs?: number };
export type DiagnosticSummary = { plugin: string; name: string; version?: string; calls: number; errors: number; faults: number; playFailures?: number; plays?: number; avgMs: number; maxMs: number; maxSiteMs?: number; lastAt: number; codes: Record<string, number>; lastError?: { at: number; code: string; message: string; method: string }; methods: DiagnosticMethod[] };
export type DiagnosticState = { plugin: string; name: string; version: string; enabled: boolean; running: boolean; error?: { code: string; message: string } | null; fault?: string | null };
export type DiagnosticReport = { at: number; plugins: DiagnosticState[]; summary: DiagnosticSummary[]; events: DiagnosticEvent[] };

type Check = { id: string; name: string; version: string; state: "ok" | "warn" | "bad" | "skip"; ms: number; steps: { name: string; ok: boolean; detail: string }[] };
const stamp = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });
const time = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour12: false });

/** 尽力隐藏常见凭据；仍提示用户分享前检查，不能保证插件自由文本没有其它私密内容。 */
export function redactDiagnosticText(value: string): string {
  return value
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[已隐藏]@")
    .replace(/([?&](?:access[_-]?token|token|auth[_-]?key|api[_-]?key|signature|sign|st|key|password|secret)=)[^&#\s"'<>]+/gi, "$1[已隐藏]")
    .replace(/((?:authorization|cookie|set-cookie)\s*[=:]\s*)[^\r\n]+/gi, "$1[已隐藏]")
    .replace(/(["']?(?:access[_-]?token|token|password|api[_-]?key|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1[已隐藏]");
}

/** 限制 UTF-8 大小而不是 JS 字符数；保留成对 surrogate，不切坏中文或 emoji。 */
export function limitReportText(text: string, maxBytes = 3 * 1024 * 1024): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const note = "\n\n[报告超过大小上限，后续内容已截断；可单独导出某个源。]\n";
  const room = Math.max(0, maxBytes - encoder.encode(note).length);
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encoder.encode(text.slice(0, mid)).length <= room) low = mid; else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  return text.slice(0, low) + note;
}

export function diagnosticFilename(at: number, pluginId?: string): string {
  const date = new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const id = pluginId ? "_" + pluginId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) : "_all";
  return `HGhub_diagnostics_${date}${id}.txt`;
}

export function formatDiagnosticReport(input: {
  report: DiagnosticReport; checks?: Check[] | null; checkedAt?: number;
  logs: Record<string, DiagnosticLog[]>; logErrors?: Record<string, string>; focusId?: string; appVersion: string;
}): string {
  const { report, logs, logErrors = {}, focusId } = input;
  const selected = report.plugins.filter(p => focusId ? p.plugin === focusId : p.enabled || report.summary.some(s => s.plugin === p.plugin));
  const lines = [`HGhub 诊断报告 ${stamp(report.at)}`, `App ${input.appVersion} · ${focusId ? "单源报告" : "全部源报告"}`,
    "含体检、调用统计、媒体事件及插件日志；仅导出当前缓冲，不是完整历史。",
    "每源最多保留最近200行插件日志和200条事件；常见凭据已尝试隐藏，分享前请检查。"];
  if (!selected.length) lines.push("\n当前没有符合范围的源。");
  for (const p of selected) {
    const s = report.summary.find(s => s.plugin === p.plugin);
    lines.push(`\n## ${p.name} (${p.plugin} v${p.version})`);
    if (p.fault) lines.push(`运行时：${p.fault}`);
    if (p.error) lines.push(`加载：${p.error.code} ${p.error.message}`);
    const c = input.checks?.find(c => c.id === p.plugin);
    if (c) {
      const stale = c.version !== p.version;
      lines.push(`体检：${({ ok: "通过", warn: "有小问题", bad: "播不了", skip: "跳过" })[c.state]} · ${c.ms}ms${input.checkedAt ? " · " + stamp(input.checkedAt) : ""}${stale ? `（旧插件版本 ${c.version}，需重新体检）` : ""}`);
      for (const step of c.steps) lines.push(`  ${step.ok ? "✓" : "✗"} ${step.name}${step.detail ? "：" + step.detail : ""}`);
    } else lines.push("体检：未记录");
    if (s) {
      lines.push(`调用 ${s.calls} 次，失败 ${s.errors}，播放器失败事件 ${s.playFailures || 0}，平均 ${s.avgMs}ms，最长 ${s.maxMs}ms`);
      for (const m of s.methods) lines.push(`  ${m.method}: ${m.calls} 次 / 失败 ${m.errors} / 平均 ${m.avgMs}ms / 最长 ${m.maxMs}ms${m.setupMs ? ` / 宿主准备累计 ${m.setupMs}ms` : ""}`);
      if (Object.keys(s.codes).length) lines.push("错误码：" + Object.entries(s.codes).map(([k, v]) => `${k}×${v}`).join(" "));
    }
    const allLogs = logs[p.plugin] || [], rows = allLogs.filter(l => !l.dropped).slice(-200);
    lines.push(`插件日志（最近 ${rows.length} 行）：`);
    if (logErrors[p.plugin]) lines.push(`  [读取失败] ${logErrors[p.plugin]}（不是“没有日志”）`);
    else if (!rows.length) lines.push("  暂无日志");
    const dropped = allLogs.find(l => l.dropped)?.dropped;
    if (dropped) lines.push(`  [速率限制] 宿主已丢弃 ${dropped} 行`);
    for (const l of rows) lines.push(`  [${time(l.at)}] ${l.level} ${l.text}`);
    const events = report.events.filter(e => e.plugin === p.plugin).slice(0, 200);
    lines.push(`最近事件（${events.length} 条）：`);
    for (const e of events) {
      const detail = e.kind === "call" ? `${e.method || "调用"} ${e.ms ?? 0}ms ${e.ok ? "成功" : `${e.code || "ERROR"} ${e.message || ""}`}${e.params ? " " + JSON.stringify(e.params) : ""}`
        : e.kind === "media" ? `媒体 ${e.method || "GET"} ${e.range || ""} HTTP ${e.status ?? 0} ${e.ms ?? 0}ms ${e.contentType || ""} ${e.code || ""} ${e.message || ""}`
        : `${e.level || "info"} ${e.message || ""}`;
      lines.push(`  [${time(e.at)}] ${detail}`);
    }
  }
  return limitReportText(redactDiagnosticText(lines.join("\n")));
}
