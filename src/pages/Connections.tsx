import React, { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { CoreStatus, MihomoProxy, SiteStat } from "../api";
import {
  clearConnectionsLocal,
  removeConnectionLocal,
  useConnectionsStream,
} from "../connectionsStream";
import type { EnrichedConnection } from "../connectionsStream";
import { formatBytes, formatRate, formatRelative } from "../format";
import { Segmented } from "../components/ui";
import TrafficFlow from "../components/TrafficFlow";
import type { FlowSelection } from "../components/TrafficFlow";
import { IconClose, IconSearch, IconTrashCircle } from "../components/Icons";
import { useToast } from "../components/Toast";

/** 实时连接：实时流量拓扑流向图 + 连接明细表格 + 站点累计统计（流量总大小与总请求数）。 */

const MAX_ROWS = 200;

export type ConnectionsViewMode = "split" | "flow" | "table" | "sites";
type SiteSortKey = "total" | "requests" | "download" | "upload" | "lastSeen";
type SiteRouteFilter = "all" | "proxy" | "direct";

const VIEW_MODES: { value: ConnectionsViewMode; label: string }[] = [
  { value: "split", label: "流向 + 明细" },
  { value: "flow", label: "流向图" },
  { value: "table", label: "连接列表" },
  { value: "sites", label: "站点统计" },
];

const SITE_ROUTE_FILTERS: { value: SiteRouteFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "proxy", label: "代理" },
  { value: "direct", label: "直连" },
];

function classifySiteRoute(s: SiteStat): { label: string; kind: "proxy" | "direct" | "reject" | "mixed" } {
  const hasProxy = s.proxyRequests > 0;
  const hasDirect = s.directRequests > 0;
  const hasReject = s.rejectRequests > 0;
  const kinds = (hasProxy ? 1 : 0) + (hasDirect ? 1 : 0) + (hasReject ? 1 : 0);
  if (kinds > 1) return { label: "混合", kind: "mixed" };
  if (hasDirect) return { label: "直连", kind: "direct" };
  if (hasReject) return { label: "拦截", kind: "reject" };
  return { label: "代理", kind: "proxy" };
}

export default function Connections({
  status,
  initialView,
}: {
  status: CoreStatus;
  initialView?: ConnectionsViewMode;
}) {
  const { showToast } = useToast();
  const [proxyTable, setProxyTable] = useState<Record<string, MihomoProxy>>({});
  const [viewMode, setViewMode] = useState<ConnectionsViewMode>(initialView ?? "split");
  const [selectedNode, setSelectedNode] = useState<FlowSelection | null>(null);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);

  // 站点统计状态
  const [siteStats, setSiteStats] = useState<SiteStat[]>([]);
  const [siteSort, setSiteSort] = useState<SiteSortKey>("total");
  const [siteSortAsc, setSiteSortAsc] = useState(false);
  const [siteRoute, setSiteRoute] = useState<SiteRouteFilter>("all");

  useEffect(() => {
    if (initialView) setViewMode(initialView);
  }, [initialView]);

  // 拉取代理表以便精确区分策略组与叶节点（兼容真实 mihomo 与 mock 的 chains 顺序）
  useEffect(() => {
    let alive = true;
    const loadProxies = async () => {
      try {
        const { all } = await api.getProxies();
        if (alive) setProxyTable(all);
      } catch {
        /* 内核未运行时静默 */
      }
    };
    loadProxies();
    const t = setInterval(loadProxies, 15000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [status.running]);

  const { connections, uploadTotal, downloadTotal, rateUpTotal, rateDownTotal } =
    useConnectionsStream(proxyTable);

  // 切换到「站点统计」视图时立即拉取并每 2s 刷新
  useEffect(() => {
    if (viewMode !== "sites") return;
    let alive = true;
    const loadSites = async () => {
      try {
        const list = await api.siteStats();
        if (alive) setSiteStats(list);
      } catch {
        /* 静默 */
      }
    };
    loadSites();
    const t = setInterval(loadSites, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [viewMode]);

  const sortedRows = useMemo(
    () =>
      [...connections].sort(
        (a, b) => b.rateTotal - a.rateTotal || b.download + b.upload - (a.download + a.upload),
      ),
    [connections],
  );

  const filtered = useMemo(() => {
    let list = sortedRows;
    if (selectedNode) {
      const keys = new Set(selectedNode.memberKeys);
      list = list.filter((c) => {
        if (selectedNode.kind === "source") return keys.has(c.sourceLabel);
        if (selectedNode.kind === "host") return keys.has(c.rootHost);
        return keys.has(c.exitName);
      });
    }

    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) =>
      [
        c.metadata.host,
        c.metadata.destinationIP,
        c.metadata.process,
        c.sourceLabel,
        c.rootHost,
        c.exitName,
        c.exitGroup,
        c.rule,
        c.rulePayload,
        c.chains.join(" "),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [sortedRows, selectedNode, search]);

  const truncated = filtered.length > MAX_ROWS;
  const view = truncated ? filtered.slice(0, MAX_ROWS) : filtered;

  const targetText = useCallback((c: EnrichedConnection) => {
    const port = c.metadata.destinationPort || "";
    if (c.metadata.host) return `${c.metadata.host}:${port}`;
    return `${c.metadata.destinationIP || "?"}:${port}`;
  }, []);

  const ruleText = useCallback((c: EnrichedConnection) => {
    if (c.rulePayload) return `${c.rule} ${c.rulePayload}`;
    return c.rule || "—";
  }, []);

  const closeConn = useCallback(
    async (c: EnrichedConnection) => {
      try {
        await api.deleteConnection(c.id);
        removeConnectionLocal(c.id);
        showToast("已关闭该连接", "success");
      } catch (e) {
        showToast(`关闭失败：${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
    [showToast],
  );

  const closeAll = useCallback(async () => {
    try {
      await api.closeAllConnections();
      clearConnectionsLocal();
      setSelectedNode(null);
      showToast("已关闭全部连接", "success");
    } catch (e) {
      showToast(`关闭失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, [showToast]);

  const clearSites = useCallback(async () => {
    try {
      await api.clearSiteStats();
      setSiteStats([]);
      showToast("已清空站点统计", "success");
    } catch (e) {
      showToast(`清空失败：${e instanceof Error ? e.message : String(e)}`, "error");
    }
  }, [showToast]);

  const toggleSiteSort = useCallback(
    (key: SiteSortKey) => {
      if (siteSort === key) {
        setSiteSortAsc((v) => !v);
      } else {
        setSiteSort(key);
        setSiteSortAsc(false);
      }
    },
    [siteSort],
  );

  const siteSummary = useMemo(() => {
    let requests = 0;
    let upload = 0;
    let download = 0;
    let total = 0;
    let proxyReqs = 0;
    let directReqs = 0;
    let maxSiteTotal = 0;
    for (const s of siteStats) {
      requests += s.requests;
      upload += s.upload;
      download += s.download;
      total += s.total;
      proxyReqs += s.proxyRequests;
      directReqs += s.directRequests;
      if (s.total > maxSiteTotal) maxSiteTotal = s.total;
    }
    return {
      siteCount: siteStats.length,
      requests,
      upload,
      download,
      total,
      proxyReqs,
      directReqs,
      maxSiteTotal,
    };
  }, [siteStats]);

  const filteredSites = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = siteStats.filter((s) => {
      if (siteRoute === "proxy" && s.proxyRequests === 0) return false;
      if (siteRoute === "direct" && s.directRequests === 0) return false;
      if (!q) return true;
      if (s.site.toLowerCase().includes(q)) return true;
      return (s.hosts ?? []).some((h) => h.toLowerCase().includes(q));
    });
    const dir = siteSortAsc ? 1 : -1;
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (siteSort === "total") cmp = a.total - b.total;
      else if (siteSort === "requests") cmp = a.requests - b.requests;
      else if (siteSort === "download") cmp = a.download - b.download;
      else if (siteSort === "upload") cmp = a.upload - b.upload;
      else cmp = (a.lastSeen || "").localeCompare(b.lastSeen || "");
      if (cmp !== 0) return cmp * dir;
      return b.total - a.total || b.requests - a.requests;
    });
  }, [siteStats, search, siteRoute, siteSort, siteSortAsc]);

  const siteTruncated = filteredSites.length > MAX_ROWS;
  const siteView = siteTruncated ? filteredSites.slice(0, MAX_ROWS) : filteredSites;

  const sortArrow = (key: SiteSortKey) => {
    if (siteSort !== key) return "";
    return siteSortAsc ? " ↑" : " ↓";
  };

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">实时连接</h1>
        <div className="spacer" />
        <div className="header-actions">
          <div className="flow-view-tabs">
            <Segmented options={VIEW_MODES} value={viewMode} onChange={setViewMode} />
          </div>
          {viewMode !== "flow" && (
            <>
              {searchOpen && (
                <input
                  autoFocus
                  className="header-search"
                  placeholder={viewMode === "sites" ? "搜索站点 / 子域名…" : "搜索 host / 进程 / 规则…"}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              )}
              <button
                className="icon-btn"
                title="搜索"
                onClick={() => {
                  setSearchOpen((v) => !v);
                  setSearch("");
                }}
              >
                {searchOpen ? <IconClose /> : <IconSearch />}
              </button>
            </>
          )}
          <button
            className="icon-btn danger"
            title={viewMode === "sites" ? "清空站点统计" : "关闭全部连接"}
            onClick={viewMode === "sites" ? clearSites : closeAll}
          >
            <IconTrashCircle />
          </button>
        </div>
      </div>

      {(viewMode === "split" || viewMode === "flow") && (
        <div style={{ marginBottom: viewMode === "split" ? 16 : 0 }}>
          <TrafficFlow
            connections={connections}
            running={status.running}
            maxHosts={viewMode === "flow" ? 12 : 9}
            selected={selectedNode}
            onSelect={setSelectedNode}
            interactiveHint={
              viewMode === "split" ? "点击节点筛选下方明细" : undefined
            }
          />
        </div>
      )}

      {viewMode === "sites" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="site-stats-summary">
            <div className="card site-stat-tile">
              <div className="dim site-stat-label">已访问站点</div>
              <div className="site-stat-value">{siteSummary.siteCount.toLocaleString()}</div>
            </div>
            <div className="card site-stat-tile">
              <div className="dim site-stat-label">总请求数</div>
              <div className="site-stat-value">{siteSummary.requests.toLocaleString()}</div>
            </div>
            <div className="card site-stat-tile">
              <div className="dim site-stat-label">总流量</div>
              <div className="site-stat-value">{formatBytes(siteSummary.total)}</div>
              <div className="dim site-stat-sub">
                ↓ {formatBytes(siteSummary.download)} · ↑ {formatBytes(siteSummary.upload)}
              </div>
            </div>
            <div className="card site-stat-tile">
              <div className="dim site-stat-label">代理 / 直连请求</div>
              <div className="site-stat-value">
                {siteSummary.proxyReqs.toLocaleString()}
                <span className="dim" style={{ fontWeight: 500, fontSize: 15 }}>
                  {" "}
                  / {siteSummary.directReqs.toLocaleString()}
                </span>
              </div>
            </div>
          </div>

          <div className="card" style={{ padding: "8px 14px 12px" }}>
            <div
              className="dim"
              style={{
                fontSize: 12,
                padding: "8px 6px",
                display: "flex",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 12,
              }}
            >
              <div className="flow-view-tabs compact">
                <Segmented options={SITE_ROUTE_FILTERS} value={siteRoute} onChange={setSiteRoute} />
              </div>
              <span>显示 {filteredSites.length} 个站点</span>
              <div className="spacer" />
              {!status.running && <span>内核未运行（展示历史累计）</span>}
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: "30%" }}>站点</th>
                    <th style={{ width: "9%" }}>路由</th>
                    <th
                      className={`num sortable${siteSort === "requests" ? " active" : ""}`}
                      style={{ width: "11%" }}
                      onClick={() => toggleSiteSort("requests")}
                    >
                      总请求数{sortArrow("requests")}
                    </th>
                    <th
                      className={`num sortable${siteSort === "download" ? " active" : ""}`}
                      style={{ width: "12%" }}
                      onClick={() => toggleSiteSort("download")}
                    >
                      下载{sortArrow("download")}
                    </th>
                    <th
                      className={`num sortable${siteSort === "upload" ? " active" : ""}`}
                      style={{ width: "12%" }}
                      onClick={() => toggleSiteSort("upload")}
                    >
                      上传{sortArrow("upload")}
                    </th>
                    <th
                      className={`num sortable${siteSort === "total" ? " active" : ""}`}
                      style={{ width: "15%" }}
                      onClick={() => toggleSiteSort("total")}
                    >
                      总流量{sortArrow("total")}
                    </th>
                    <th
                      className={`num sortable${siteSort === "lastSeen" ? " active" : ""}`}
                      style={{ width: "11%" }}
                      onClick={() => toggleSiteSort("lastSeen")}
                    >
                      最近访问{sortArrow("lastSeen")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {siteView.length === 0 && (
                    <tr>
                      <td colSpan={7} className="dim" style={{ textAlign: "center", padding: "36px 0" }}>
                        {search.trim()
                          ? "没有匹配的站点"
                          : status.running
                            ? "等待新连接产生访问统计…"
                            : "暂无访问统计"}
                      </td>
                    </tr>
                  )}
                  {siteView.map((s) => {
                    const rt = classifySiteRoute(s);
                    const pct = siteSummary.total > 0 ? (s.total / siteSummary.total) * 100 : 0;
                    const barW = siteSummary.maxSiteTotal > 0 ? Math.max(2, (s.total / siteSummary.maxSiteTotal) * 100) : 0;
                    const extraHosts = s.hosts?.length ?? 0;
                    const hostTip = extraHosts > 0 ? `${s.site}（含：${s.hosts!.join(", ")}）` : s.site;
                    return (
                      <tr key={s.site}>
                        <td title={hostTip}>
                          <div className="site-cell-main">
                            <span className="site-cell-name">{s.site}</span>
                            {extraHosts > 0 && <span className="dim site-cell-sub">+{extraHosts}</span>}
                          </div>
                          <div className="site-bar-track">
                            <div
                              className={`site-bar-fill ${rt.kind === "direct" ? "direct" : ""}`}
                              style={{ width: `${barW}%` }}
                            />
                          </div>
                        </td>
                        <td>
                          <span className={`pill ${rt.kind === "direct" ? "green" : rt.kind === "reject" ? "red" : ""}`}>
                            {rt.label}
                          </span>
                        </td>
                        <td className="num">{s.requests.toLocaleString()}</td>
                        <td className="num dim">{formatBytes(s.download)}</td>
                        <td className="num dim">{formatBytes(s.upload)}</td>
                        <td className="num">
                          <span style={{ fontWeight: 600 }}>{formatBytes(s.total)}</span>
                          {pct >= 0.1 && (
                            <span className="dim" style={{ marginLeft: 6, fontSize: 11.5 }}>
                              {pct.toFixed(1)}%
                            </span>
                          )}
                        </td>
                        <td className="num dim">{formatRelative(s.lastSeen)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {siteTruncated && (
              <div className="dim" style={{ fontSize: 12, padding: "10px 6px 0" }}>
                站点过多，已截断显示前 {MAX_ROWS} 条（共 {filteredSites.length} 条），可用搜索缩小范围。
              </div>
            )}
          </div>
        </div>
      )}

      {(viewMode === "split" || viewMode === "table") && (
        <div className="card" style={{ padding: "8px 14px 12px" }}>
          <div
            className="dim"
            style={{
              fontSize: 12,
              padding: "8px 6px",
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 16,
            }}
          >
            <span>
              连接 {filtered.length}
              {selectedNode ? ` / ${connections.length}` : ""}
            </span>
            <span>实时 ↓ {formatRate(rateDownTotal)} ↑ {formatRate(rateUpTotal)}</span>
            <span>总下载 {formatBytes(downloadTotal)}</span>
            <span>总上传 {formatBytes(uploadTotal)}</span>
            {selectedNode && (
              <button
                type="button"
                className="flow-filter-chip"
                onClick={() => setSelectedNode(null)}
                title="清除节点筛选"
              >
                <span>筛选：{selectedNode.label}</span>
                <IconClose size={12} />
              </button>
            )}
            {status.running ? null : <span style={{ color: "var(--red)" }}>内核未运行</span>}
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: "10%" }}>进程</th>
                  <th style={{ width: "20%" }}>目标</th>
                  <th style={{ width: "15%" }}>规则</th>
                  <th style={{ width: "13%" }}>出口</th>
                  <th className="num" style={{ width: "8%" }}>
                    下载
                  </th>
                  <th className="num" style={{ width: "8%" }}>
                    上传
                  </th>
                  <th className="num" style={{ width: "9%" }}>
                    下载总量
                  </th>
                  <th className="num" style={{ width: "9%" }}>
                    上传总量
                  </th>
                  <th style={{ width: "4%" }} />
                </tr>
              </thead>
              <tbody>
                {view.length === 0 && (
                  <tr>
                    <td colSpan={9} className="dim" style={{ textAlign: "center", padding: "36px 0" }}>
                      {status.running
                        ? selectedNode
                          ? `当前节点「${selectedNode.label}」暂无匹配连接`
                          : "暂无连接"
                        : "内核未运行"}
                    </td>
                  </tr>
                )}
                {view.map((c) => (
                  <tr key={c.id}>
                    <td className="dim" title={c.metadata.processPath || c.sourceLabel}>
                      {c.sourceLabel}
                    </td>
                    <td title={targetText(c)}>{targetText(c)}</td>
                    <td title={ruleText(c)}>
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          maxWidth: 180,
                          display: "inline-block",
                        }}
                      >
                        {ruleText(c)}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`pill ${c.routeKind === "direct" ? "green" : c.routeKind === "reject" ? "red" : ""}`}
                        style={{ maxWidth: 150 }}
                      >
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{c.exitName}</span>
                      </span>
                    </td>
                    <td className="num dim">{formatRate(c.rateDown)}</td>
                    <td className="num dim">{formatRate(c.rateUp)}</td>
                    <td className="num">{formatBytes(c.download)}</td>
                    <td className="num">{formatBytes(c.upload)}</td>
                    <td>
                      <button className="row-btn" title="关闭该连接" onClick={() => closeConn(c)}>
                        <IconClose size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {truncated && (
            <div className="dim" style={{ fontSize: 12, padding: "10px 6px 0" }}>
              连接过多，已截断显示前 {MAX_ROWS} 条（共 {filtered.length} 条），可用搜索缩小范围。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
