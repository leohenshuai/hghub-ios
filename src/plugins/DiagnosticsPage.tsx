import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { APP_VERSION, platform } from "../environment";
import { diagnosticFilename, formatDiagnosticReport, type DiagnosticEvent as Ev, type DiagnosticLog as LogLine, type DiagnosticSummary as Sum, type DiagnosticState as State, type DiagnosticReport as Report } from "./diagnosticReport";
import { copyDiagnosticText, exportDiagnosticText } from "./diagnosticTransfer";
import { IBack, IRefresh } from "../icons";
import { pluginError } from "./client";
import { usePluginRequests } from "./usePluginRequests";
import { useHost } from "./HostContext";
import { checkAll, readChecks, saveChecks, type CheckResult, type Progress } from "./sourceCheck";


const time = (t: number) => new Date(t).toLocaleTimeString("zh-CN", { hour12: false });
const health = (s?: Sum, st?: State) => {
  if (st?.fault || st?.error) return { tone: "bad", text: st.fault ? "已停用（运行时故障）" : "加载失败" };
  if (!s || !s.calls) return { tone: "idle", text: "暂无调用" };
  // 插件返回成功不等于能播：播放器报错（MEDIA_ERR）也计入，并单独标出
  const pf = s.playFailures || 0, plays = s.plays || 0;
  if (pf && plays && pf / plays >= 0.5) return { tone: "bad", text: `播放失败 ${pf}/${plays}` };
  const r = s.errors / s.calls;
  if (r >= 0.5) return { tone: "bad", text: `失败率 ${Math.round(r * 100)}%` };
  if (pf) return { tone: "warn", text: `播放失败 ${pf}${plays ? "/" + plays : ""} 次` };
  // maxMs 含宿主侧的排队与冷启动（首次调用要建 QuickJS runtime）：按 maxSiteMs 判，否则冷启动一次就报「响应偏慢」
  const siteMax = s.maxSiteMs ?? s.maxMs;
  if (r > 0 || siteMax > 20000) return { tone: "warn", text: r > 0 ? `失败 ${s.errors}/${s.calls}` : "响应偏慢" };
  return { tone: "ok", text: "正常" };
};
/** 体检的 state 与日志侧 tone 对齐：播不了=bad，小问题=warn，正常=ok，跳过=idle。 */
const checkTone = (c: CheckResult) => ({ bad: "bad", warn: "warn", ok: "ok", skip: "idle" } as const)[c.state];
const toneRank: Record<string, number> = { bad: 0, warn: 1, ok: 2, idle: 3 };
/** 日志与体检合成一个结论：体检亲自拉过视频流，比「没出过错」更可信，所以取更差的那个。 */
const mergedHealth = (s?: Sum, st?: State, c?: CheckResult) => {
  const h = health(s, st);
  if (!c) return h;
  const ct = checkTone(c);
  // 没有任何调用记录（idle）时，体检就是唯一依据；这条必须先于「取更差」，否则 ok 会被当成比 idle「更差」
  if (h.tone === "idle") return ct === "ok" ? { tone: "ok", text: "体检通过" } : ct === "idle" ? h : { tone: ct as string, text: `体检：${c.state === "bad" ? "播不了" : "有小问题"}` };
  if (toneRank[ct] < toneRank[h.tone]) return { tone: ct as string, text: `体检：${c.state === "bad" ? "播不了" : c.state === "warn" ? "有小问题" : "已跳过"}` };
  return h;
};
const toneColor: Record<string, string> = { ok: "#3ecf8e", warn: "#f5a623", bad: "#ff5f56", idle: "#7a7a85" };

/** 诊断中心：汇总所有源的调用情况，出问题时一眼看到哪个源、哪个方法、什么错误，并可一键复制报告。 */
export default function DiagnosticsPage({ onBack, focusId }: { onBack: () => void; focusId?: string }) {
  const request = usePluginRequests();
  const [report, setReport] = useState<Report | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [focus, setFocus] = useState<string | null>(focusId || null), [onlyErrors, setOnlyErrors] = useState(false), [copied, setCopied] = useState("");
  const host = useHost();
  // 体检：用本机网络真实跑一遍每个源（列表→详情→解析→拉视频流），结论与实际观看一致
  const [checks, setChecks] = useState<CheckResult[] | null>(() => readChecks()?.results || null), [progress, setProgress] = useState<Progress | null>(null);
  const [checkedAt, setCheckedAt] = useState(() => readChecks()?.at || 0);
  const abort = useRef<AbortController | null>(null);
  const runCheck = async () => {
    if (progress) { abort.current?.abort(); setProgress(null); return; }
    const ac = new AbortController(); abort.current = ac;
    setChecks(null); setProgress({ done: 0, total: 0, current: "准备中" });
    try { const r = await checkAll(host.plugins, setProgress, ac.signal); setChecks(r); if (r.length) { saveChecks(r); setCheckedAt(Date.now()); } }
    catch (e) { setError(pluginError(e)); }
    finally { setProgress(null); }
  };
  const load = async () => {
    setBusy(true); setError("");
    try { setReport(await request<Report>("diagnostics", { limit: 800 })); } catch (e) { setError(pluginError(e)); } finally { setBusy(false); }
  };
  const [pluginLogs, setPluginLogs] = useState<Record<string, LogLine[]>>({}), [logLevel, setLogLevel] = useState<"all" | "warn" | "error">("all");
  const loadLogs = async (id: string) => {
    try { const l = await request<LogLine[]>("logs", { id }); setPluginLogs(old => ({ ...old, [id]: Array.isArray(l) ? l : [] })); } catch { /* 该源没加载时没有日志，忽略 */ }
  };
  useEffect(() => { void load(); const t = setInterval(() => void load(), 5000); return () => clearInterval(t); }, []);
  useEffect(() => { if (!focus) return; void loadLogs(focus); const t = setInterval(() => void loadLogs(focus), 5000); return () => clearInterval(t); }, [focus]);
  /* 从插件页跳进来时，把对应卡片滚到可见位置 */
  const focusRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (focusId && report) focusRef.current?.scrollIntoView({ block: "start" }); }, [focusId, !!report]);

  const checkOf = useMemo(() => new Map((checks || []).map(c => [c.id, c])), [checks]);
  const rows = useMemo(() => {
    if (!report) return [];
    const sums = new Map(report.summary.map(s => [s.plugin, s]));
    return report.plugins.filter(p => p.enabled || sums.has(p.plugin)).map(st => ({ st, s: sums.get(st.plugin) }))
      .sort((a, b) => {
        const rank = (x: typeof a) => toneRank[mergedHealth(x.s, x.st, checkOf.get(x.st.plugin)).tone];
        return rank(a) - rank(b) || (b.s?.lastAt || 0) - (a.s?.lastAt || 0);
      });
  }, [report, checkOf]);
  const nameOf = useMemo(() => new Map((report?.plugins || []).map(p => [p.plugin, p.name])), [report]);
  const events = useMemo(() => (report?.events || []).filter(e => (!focus || e.plugin === focus) && (!onlyErrors || e.ok === false || e.level === "error" || e.level === "warn")), [report, focus, onlyErrors]);

  const [transfer, setTransfer] = useState<"copy" | "export" | null>(null);
  const transferring = useRef(false), alive = useRef(true);
  const [manualReport, setManualReport] = useState<{ text: string; filename: string } | null>(null);
  const manualText = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // 复制与导出均重新取当前快照，补齐未展开过的源的日志，不再依赖 UI 缓存。
  // 限并发3，避免一次向所有源发送读取请求；单源日志读取失败会在报告明确标注。
  const prepareReport = async (all: boolean) => {
    const fresh = await request<Report>("diagnostics", { limit: 3000 });
    const scope = all ? undefined : focus || undefined;
    if (!all && !scope) throw new Error("请先选择一个源");
    const selected = fresh.plugins.filter(p => scope ? p.plugin === scope : p.enabled || fresh.summary.some(s => s.plugin === p.plugin));
    if (!all && !selected.length) throw new Error("该源已不存在，请刷新后重试");
    const logs: Record<string, LogLine[]> = {}, logErrors: Record<string, string> = {};
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(3, selected.length) }, async () => {
      while (cursor < selected.length) {
        const id = selected[cursor++].plugin;
        try { const l = await request<LogLine[]>("logs", { id }); logs[id] = Array.isArray(l) ? l : []; }
        catch (e) { logErrors[id] = pluginError(e); }
      }
    }));
    if (!alive.current) throw new Error("页面已关闭");
    setPluginLogs(old => ({ ...old, ...logs }));
    return { text: formatDiagnosticReport({ report: fresh, logs, logErrors, checks, checkedAt, focusId: scope, appVersion: APP_VERSION }), filename: diagnosticFilename(fresh.at, scope) };
  };
  const nativeIO = platform === "ios" && isTauri();
  const transferReport = async (kind: "copy" | "export", all: boolean) => {
    if (transferring.current) return;
    transferring.current = true; setTransfer(kind); setCopied("正在整理诊断报告…");
    let prepared: { text: string; filename: string } | undefined;
    try {
      prepared = await prepareReport(all);
      if (kind === "copy") {
        await copyDiagnosticText(prepared.text, nativeIO ? { nativeCopy: text => invoke<void>("diagnostics_copy_text", { text }) } : {});
        if (alive.current) setCopied(all ? "已复制全部报告（含体检与插件日志）" : "已复制该源报告");
      } else {
        const result = await exportDiagnosticText(prepared.text, prepared.filename, nativeIO ? { nativeExport: (text, filename) => invoke<string>("diagnostics_export_text", { text, filename }) } : {});
        if (alive.current) setCopied(result === "share-presented" ? "已打开系统分享面板，可选择“存储到文件”或分享；取消不会保存。" : "已发起 TXT 文件下载，请查看浏览器下载记录。");
      }
    } catch (e) {
      if (!alive.current) return;
      setCopied(`${kind === "copy" ? "复制" : "导出"}失败：${pluginError(e)}${prepared ? "。报告仍保留在下方窗口，可长按复制或重试导出。" : "，请重试。"}`);
      if (prepared) setManualReport(prepared);
    } finally {
      transferring.current = false; if (alive.current) setTransfer(null);
    }
  };
  const retryManualExport = async () => {
    if (!manualReport || transferring.current) return;
    transferring.current = true; setTransfer("export");
    try {
      const result = await exportDiagnosticText(manualReport.text, manualReport.filename, nativeIO ? { nativeExport: (text, filename) => invoke<string>("diagnostics_export_text", { text, filename }) } : {});
      if (alive.current) setCopied(result === "share-presented" ? "已打开系统分享面板，保存或取消由你决定。" : "已发起 TXT 文件下载。");
    } catch (e) { if (alive.current) setCopied("导出失败：" + pluginError(e)); }
    finally { transferring.current = false; if (alive.current) setTransfer(null); }
  };
  const clear = async () => { try { await request("diagnostics.clear"); await load(); } catch (e) { setError(pluginError(e)); } };

  const totals = rows.reduce((a, r) => { const t = mergedHealth(r.s, r.st, checkOf.get(r.st.plugin)).tone; a[t] = (a[t] || 0) + 1; return a; }, {} as Record<string, number>);
  return <div className="absolute inset-0 bg-bg flex flex-col hpp-diagnostics">
    <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
      <div className="px-3 pt-2 pb-3 flex items-center gap-2">
        <button onClick={onBack} aria-label="返回" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
        <h1 className="flex-1 text-[20px] font-bold text-on">诊断中心</h1>
        <button onClick={() => void load()} disabled={busy} aria-label="刷新" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IRefresh size={18} /></button>
      </div>
      <div className="px-4 pb-3 flex flex-wrap gap-2 text-[11px]">
        {(["bad", "warn", "ok", "idle"] as const).map(t => <span key={t} className="px-2 py-1 rounded-full bg-s3 text-on"><i style={{ display: "inline-block", width: 7, height: 7, borderRadius: 9, background: toneColor[t], marginRight: 5 }} />{({ bad: "异常", warn: "有失败", ok: "正常", idle: "未调用" })[t]} {totals[t] || 0}</span>)}
        <button className="px-2 py-1 rounded-full bg-s3 text-primary disabled:opacity-50" disabled={!report || !!transfer} onClick={() => void transferReport("copy", true)}>复制全部报告</button>
        <button className="px-2 py-1 rounded-full bg-s3 text-primary disabled:opacity-50" disabled={!report || !!transfer} onClick={() => void transferReport("export", true)}>导出全部日志 TXT</button>
        <button className="px-2 py-1 rounded-full bg-s3 text-primary" onClick={() => void runCheck()}>{progress ? `体检中 ${progress.done}/${progress.total} 停止` : checks ? "重新体检" : "体检全部源"}</button>
        <button className="px-2 py-1 rounded-full bg-s3 text-mut" onClick={() => void clear()}>清空</button>
      </div>
    </div>
    <div className="flex-1 overflow-y-auto px-3 pb-24">
      {error && <p className="text-[12px] text-red-400 p-2">{error}</p>}
      {copied && <p className="text-[12px] text-primary p-2" role="status">{copied}</p>}
      <p className="text-[10.5px] text-mut px-1 py-2">自动记录所有源的每次调用（首页、分类、搜索、详情、播放…），每 5 秒刷新。参数里不记录账号密码。复制和导出均包含体检、调用事件及各源插件日志。分享前请检查报告是否含私密内容。</p>
      {(progress || checks) && <div className="rounded-(--r-sm) bg-s1 mb-2 px-3 py-2.5">
        {progress && <>
          <div className="text-[11.5px] text-mut mb-1.5">正在体检 <b className="text-on">{progress.current}</b>（{progress.done}/{progress.total}）</div>
          {progress.total > 0 && <div style={{ height: 3, background: "var(--p-s3)", borderRadius: 9, overflow: "hidden" }}>
            <div style={{ width: `${Math.round(progress.done / progress.total * 100)}%`, height: "100%", background: toneColor.ok, transition: "width .3s" }} />
          </div>}
        </>}
        {checks && !progress && <div className="text-[11.5px] text-mut">
          上次体检 {checkedAt ? time(checkedAt) : ""} · <b style={{ color: toneColor.ok }}>{checks.filter(c => c.state === "ok").length} 正常</b> · <b style={{ color: toneColor.warn }}>{checks.filter(c => c.state === "warn").length} 小问题</b> · <b style={{ color: toneColor.bad }}>{checks.filter(c => c.state === "bad").length} 播不了</b>
          <span className="block text-[10.5px] mt-0.5">结果已并进下面每个源的卡片，展开即可看到每一步</span>
        </div>}
      </div>}

      {rows.map(({ st, s }) => {
        const chk = checkOf.get(st.plugin), h = mergedHealth(s, st, chk), open = focus === st.plugin;
        return <div key={st.plugin} ref={st.plugin === focusId ? focusRef : undefined} className="rounded-(--r-sm) bg-s1 mb-2 overflow-hidden">
          <button className="w-full text-left px-3 py-2.5 flex items-center gap-2.5" onClick={() => setFocus(open ? null : st.plugin)}>
            <i style={{ width: 9, height: 9, borderRadius: 9, background: toneColor[h.tone], flexShrink: 0 }} />
            <span className="flex-1 min-w-0"><span className="block text-[13px] text-on truncate">{st.name} <small className="text-mut">v{st.version}</small></span>
              <span className="block text-[10.5px] text-mut truncate">{h.text}{s ? ` · ${s.calls} 次 · 平均 ${s.avgMs}ms` : ""}{chk && h.text.indexOf("体检") < 0 ? ` · 体检${chk.state === "ok" ? "通过" : chk.state === "warn" ? "有小问题" : chk.state === "bad" ? "播不了" : "跳过"}` : ""}{s?.lastError ? ` · 最近错误 ${s.lastError.method}：${s.lastError.message}` : ""}</span></span>
          </button>
          {open && <div className="px-3 pb-3 text-[11px] text-on">
            {st.fault && <p className="text-red-400 mb-1">运行时：{st.fault}</p>}
            {st.error && <p className="text-red-400 mb-1">加载：{st.error.code} {st.error.message}</p>}
            {chk && <div className="mb-2 rounded bg-s3 px-2 py-1.5">
              <p className="text-mut mb-1">体检 · {(chk.ms / 1000).toFixed(1)}s{checkedAt ? " · " + time(checkedAt) : ""}</p>
              {chk.steps.map((x, i) => <p key={i} style={{ color: x.ok ? undefined : toneColor.bad }}>{x.ok ? "✓" : "✗"} {x.name}{x.detail ? <span className="text-mut">：{x.detail}</span> : null}</p>)}
            </div>}
            {(() => {
              const all = pluginLogs[st.plugin] || [], lost = all.find(l => l.dropped)?.dropped || 0;
              const lines = all.filter(l => !l.dropped && (logLevel === "all" || (logLevel === "warn" ? l.level === "warn" || l.level === "error" : l.level === "error")));
              return <div className="mb-2 rounded bg-s3 px-2 py-1.5">
                <div className="flex items-center gap-2 mb-1"><p className="text-mut flex-1">插件日志 · {all.filter(l => !l.dropped).length} 行</p>
                  {(["all", "warn", "error"] as const).map(k => <button key={k} onClick={() => setLogLevel(k)} className="px-1.5 rounded-full" style={{ background: logLevel === k ? "var(--p-s1)" : "transparent", color: logLevel === k ? undefined : "var(--p-mut)" }}>{({ all: "全部", warn: "警告+", error: "错误" })[k]}</button>)}</div>
                {lost > 0 && <p style={{ color: toneColor.warn }} className="mb-1">宿主按每分钟 240 行的速率限制已丢弃 {lost} 行，这份日志不是全的</p>}
                {!lines.length && <p className="text-mut">{all.length ? "没有符合筛选的行" : "暂无日志（插件还没写过，或尚未加载）"}</p>}
                {lines.slice(-60).reverse().map((l, i) => <p key={i} className="break-all leading-snug" style={{ color: l.level === "error" ? toneColor.bad : l.level === "warn" ? toneColor.warn : undefined }}><span className="text-mut">{time(l.at)} </span>{l.text}</p>)}
              </div>;
            })()}
            {s && <table className="w-full mb-2" style={{ borderCollapse: "collapse" }}><thead><tr className="text-mut"><th className="text-left font-normal">方法</th><th className="font-normal">次数</th><th className="font-normal">失败</th><th className="font-normal">平均</th><th className="font-normal">最长</th></tr></thead>
              <tbody>{s.methods.map(m => <tr key={m.method}><td className="py-0.5">{m.method}</td><td className="text-center">{m.calls}</td><td className="text-center" style={{ color: m.errors ? toneColor.bad : undefined }}>{m.errors}</td><td className="text-center">{m.avgMs}ms</td><td className="text-center">{m.maxMs}ms</td></tr>)}</tbody></table>}
            {s && !!Object.keys(s.codes).length && <p className="text-mut mb-2">错误码：{Object.entries(s.codes).map(([c, n]) => `${c} × ${n}`).join("，")}</p>}
            <div className="flex flex-wrap gap-2"><button className="px-2 py-1 rounded-full bg-s3 text-primary disabled:opacity-50" disabled={!!transfer} onClick={() => void transferReport("copy", false)}>复制该源报告</button>
              <button className="px-2 py-1 rounded-full bg-s3 text-primary disabled:opacity-50" disabled={!!transfer} onClick={() => void transferReport("export", false)}>导出该源日志 TXT</button>
              <label className="px-2 py-1 rounded-full bg-s3 flex items-center gap-1"><input type="checkbox" checked={onlyErrors} onChange={e => setOnlyErrors(e.target.checked)} />只看错误</label></div>
          </div>}
        </div>;
      })}
      {!!report && !rows.length && <p className="text-[12px] text-mut p-3">还没有已启用的源。</p>}
      <h2 className="text-[12px] text-mut mt-4 mb-1 px-1">{focus ? `${rows.find(r => r.st.plugin === focus)?.st.name || focus} 的事件` : "全部最近事件"}（{events.length}）</h2>
      <ul className="text-[10.5px] leading-snug">
        {events.slice(0, 300).map((e, i) => <li key={i} className="px-2 py-1 border-b border-s3 flex gap-2">
          <span className="text-mut shrink-0">{time(e.at)}</span>
          <span className="shrink-0" style={{ color: e.kind === "event" ? (e.level === "error" ? toneColor.bad : toneColor.warn) : e.ok ? toneColor.ok : toneColor.bad }}>●</span>
          <span className="min-w-0 break-all">{!focus && <b className="text-on">{e.name || nameOf.get(e.plugin) || e.plugin} </b>}
            {e.kind === "call" ? <>{e.method} <span className="text-mut">{e.ms}ms</span>{e.ok ? "" : ` ${e.code}：${e.message}`}{e.warnings ? ` · 数据修正 ${e.warnings}` : ""}{e.params ? <span className="text-mut"> {JSON.stringify(e.params)}</span> : null}</>
             : e.kind === "media" ? <>媒体 {e.method}{e.range ? ` ${e.range}` : ""} <span className="text-mut">{e.status || 0} · {e.ms}ms{e.contentType ? ` · ${e.contentType}` : ""}</span>{e.ok ? "" : ` ${e.code || ""}：${e.message || ""}`}</>
             : <>{e.message}</>}</span>
        </li>)}
      </ul>
    </div>
    {manualReport && <div className="absolute inset-0 z-[100] bg-black/70 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="diagnostic-manual-title">
      <div className="w-full max-w-lg rounded-2xl bg-s1 text-on flex flex-col p-4 gap-3" style={{ height: "min(75dvh, 600px)", boxSizing: "border-box" }}>
        <h2 id="diagnostic-manual-title" className="font-bold">报告已保留</h2>
        <p className="text-xs text-mut" role="status">{copied}</p>
        <p className="text-xs text-mut">长按下方文本选择“全选 → 复制”，或重试导出 TXT。此窗口关闭前不会丢失已整理的报告。</p>
        <textarea ref={manualText} readOnly aria-label="可手动复制的诊断报告" value={manualReport.text} className="flex-1 min-h-0 w-full bg-s3 rounded-lg p-2" style={{ fontSize: 16, userSelect: "text", WebkitUserSelect: "text", resize: "none", boxSizing: "border-box" }} />
        <div className="flex flex-wrap gap-2 text-sm">
          <button className="px-3 py-2 rounded-full bg-s3" onClick={() => { manualText.current?.focus(); manualText.current?.select(); manualText.current?.setSelectionRange(0, manualReport.text.length); }}>选择全部文本</button>
          <button className="px-3 py-2 rounded-full bg-s3 text-primary" disabled={!!transfer} onClick={() => void retryManualExport()}>导出 TXT</button>
          <button className="px-3 py-2 rounded-full bg-s3" disabled={!!transfer} onClick={() => setManualReport(null)}>关闭</button>
        </div>
      </div>
    </div>}
  </div>;
}
