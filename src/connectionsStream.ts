import { useEffect, useMemo, useState } from "react";
import { api, AUTO_GROUP, MAIN_GROUP } from "./api";
import type { ConnectionsSnapshot, MihomoProxy } from "./api";
import type { RawConnection } from "./mock";

/**
 * 实时连接共享数据流 & 流量流向拓扑聚合模型：
 * - 单例订阅 api.onConnections，按真实时间差 (dt) 计算每条连接的瞬时上传/下载速率；
 * - 提取根域名（rootHost）、精确解析真实 mihomo 与 mock 两种 chains 顺序的出口节点与分流类型；
 * - 将连接聚合为「来源应用 → 核心分流 Hub → 目标域名 → 出口节点 → 出站尾迹」三列拓扑，
 *   支持粘性排序（避免卡片每秒跳动）、同向分组（代理在上/直连在下减少交叉）及「其他 N 个」折叠。
 */

export type RouteKind = "proxy" | "direct" | "reject";

export interface EnrichedConnection extends RawConnection {
  rateUp: number;
  rateDown: number;
  rateTotal: number;
  rootHost: string;
  sourceLabel: string;
  exitName: string;
  exitGroup: string;
  routeKind: RouteKind;
}

export interface ConnectionsState {
  connections: EnrichedConnection[];
  uploadTotal: number;
  downloadTotal: number;
  rateUpTotal: number;
  rateDownTotal: number;
  updatedAt: number;
  hasData: boolean;
}

export interface FlowNode {
  id: string;
  kind: "source" | "host" | "exit";
  label: string;
  subLabel: string;
  routeKind: RouteKind | "mixed";
  rateUp: number;
  rateDown: number;
  rateTotal: number;
  upload: number;
  download: number;
  connCount: number;
  isOther?: boolean;
  memberKeys: string[];
}

export interface FlowEdge {
  id: string;
  stage: "src-hub" | "hub-host" | "host-exit" | "exit-out";
  fromId: string;
  toId: string;
  routeKind: RouteKind;
  rateTotal: number;
  connCount: number;
  offsetSlot?: number;
}

export interface FlowGraphData {
  sources: FlowNode[];
  hosts: FlowNode[];
  exits: FlowNode[];
  edges: FlowEdge[];
  sourceToHosts: Record<string, string[]>;
  hostToExits: Record<string, string[]>;
  hostToSources: Record<string, string[]>;
  exitToHosts: Record<string, string[]>;
  exitToSources: Record<string, string[]>;
  proxyRate: number;
  directRate: number;
  rejectRate: number;
  proxyConns: number;
  directConns: number;
  rejectConns: number;
}

export interface StickyOrder {
  sources: string[];
  hosts: string[];
  exits: string[];
}

export const OTHER_SOURCES_ID = "__other_sources__";
export const OTHER_HOSTS_ID = "__other_hosts__";
export const OTHER_EXITS_ID = "__other_exits__";

const TWO_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "org.cn",
  "net.cn",
  "gov.cn",
  "edu.cn",
  "com.hk",
  "com.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "com.sg",
  "com.au",
  "com.br",
]);

/** 从 host/IP 提取展示用主域名（ab.chatgpt.com → chatgpt.com；IPv4/IPv6 保持原样）。 */
export function extractRootHost(host: string, destIP: string): string {
  let raw = (host || "").trim();
  if (!raw) raw = (destIP || "").trim();
  if (!raw) return "未知目标";

  // 去掉端口（兼容 [::1]:443 与 domain:443，同时保留裸 IPv6）
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close !== -1) raw = raw.slice(1, close);
  } else {
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      raw = raw.slice(0, firstColon);
    }
  }

  const cleaned = raw.toLowerCase().replace(/\.+$/, "");
  if (!cleaned) return destIP?.trim() || "未知目标";

  // IPv4 / IPv6 / 单段主机名直接返回
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleaned) || cleaned.includes(":") || !cleaned.includes(".")) {
    return cleaned;
  }

  const parts = cleaned.split(".").filter(Boolean);
  if (parts.length <= 2) return cleaned;

  const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_TLDS.has(tail2) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/** 将速率（B/s）对数映射为 0..1 的视觉光强（100 B/s ≈ 0.18，10 KB/s ≈ 0.62，1 MB/s+ ≈ 1.0）。 */
export function rateToIntensity(rateBytesPerSec: number): number {
  if (!Number.isFinite(rateBytesPerSec) || rateBytesPerSec <= 0) return 0;
  // log10(1 + B/s): 50 B/s → 1.71, 1 KB/s → 3.01, 50 KB/s → 4.71, 2 MB/s → 6.32
  const lg = Math.log10(1 + rateBytesPerSec);
  return Math.max(0.08, Math.min(1, (lg - 1.0) / 5.2));
}

function classifyLeaf(
  leaf: string,
  groupHint: string,
  proxyTable?: Record<string, MihomoProxy>,
): { exitName: string; exitGroup: string; routeKind: RouteKind } {
  const upper = leaf.trim().toUpperCase();
  if (!upper || upper === "DIRECT") {
    return { exitName: "直连", exitGroup: "不经代理", routeKind: "direct" };
  }
  if (upper.startsWith("REJECT")) {
    return { exitName: "拦截", exitGroup: "已拦截", routeKind: "reject" };
  }
  const cleanGroup = groupHint && groupHint !== leaf ? groupHint : proxyTable?.[leaf]?.type || "代理";
  return { exitName: leaf, exitGroup: cleanGroup, routeKind: "proxy" };
}

/**
 * 解析出口节点与策略组：
 * - 真实 mihomo（adapter/outbound/base.go + selector.go）：chains 为 [叶节点, ..., 最外层组]
 * - mock.ts：chains 为 [最外层组, ..., 叶节点]
 * 通过识别首项是否为策略组自动兼容两种顺序。
 */
export function resolveExitInfo(
  chains: string[],
  proxyTable?: Record<string, MihomoProxy>,
): { exitName: string; exitGroup: string; routeKind: RouteKind } {
  if (!chains || chains.length === 0) {
    return { exitName: "—", exitGroup: "未知", routeKind: "direct" };
  }
  if (chains.length === 1) {
    return classifyLeaf(chains[0], "", proxyTable);
  }

  const isKnownGroup = (name: string) =>
    name === MAIN_GROUP || name === AUTO_GROUP || Array.isArray(proxyTable?.[name]?.all);

  const first = chains[0];
  const last = chains[chains.length - 1];
  // mock 顺序：首项是组（且末项不是组）
  const mockOrder = isKnownGroup(first) && !isKnownGroup(last);

  if (mockOrder) {
    const leaf = last;
    const groupHint = chains.length >= 3 ? chains[1] : first;
    return classifyLeaf(leaf, groupHint, proxyTable);
  }

  // 真实 mihomo 顺序：首项是叶节点
  const leaf = first;
  const groupHint = chains.length >= 3 ? chains[1] : last;
  return classifyLeaf(leaf, groupHint, proxyTable);
}

/** 提取来源进程/IP 展示名。 */
export function resolveSourceLabel(c: RawConnection): string {
  const rawProc = (c.metadata.process || "").trim();
  if (rawProc) {
    const base = rawProc.split(/[\\/]/).pop() || rawProc;
    return base.replace(/\.exe$/i, "") || rawProc;
  }
  const srcIp = (c.metadata.sourceIP || "").trim();
  if (srcIp && srcIp !== "127.0.0.1" && srcIp !== "::1" && srcIp !== "localhost") {
    return srcIp;
  }
  return "本机应用";
}

interface AggItem {
  key: string;
  label: string;
  subLabel: string;
  rateUp: number;
  rateDown: number;
  rateTotal: number;
  upload: number;
  download: number;
  connCount: number;
  proxyConns: number;
  directConns: number;
  rejectConns: number;
  proxyRate: number;
  directRate: number;
  rejectRate: number;
}

const ROUTE_BUCKET_ORDER: Record<RouteKind, number> = {
  proxy: 0,
  direct: 1,
  reject: 2,
};

function dominantRouteKind(item: Pick<AggItem, "proxyConns" | "directConns" | "rejectConns" | "proxyRate" | "directRate" | "rejectRate">): RouteKind {
  // 优先按瞬时速率判主路由，其次按连接数
  const pScore = item.proxyRate * 100 + item.proxyConns;
  const dScore = item.directRate * 100 + item.directConns;
  const rScore = item.rejectRate * 100 + item.rejectConns;
  if (pScore >= dScore && pScore >= rScore && item.proxyConns > 0) return "proxy";
  if (dScore >= rScore && item.directConns > 0) return "direct";
  if (item.rejectConns > 0) return "reject";
  return item.proxyConns > 0 ? "proxy" : "direct";
}

function nodeRouteKind(item: Pick<AggItem, "proxyConns" | "directConns" | "rejectConns" | "proxyRate" | "directRate" | "rejectRate">): RouteKind | "mixed" {
  const activeKinds =
    (item.proxyConns > 0 ? 1 : 0) +
    (item.directConns > 0 ? 1 : 0) +
    (item.rejectConns > 0 ? 1 : 0);
  if (activeKinds > 1) return "mixed";
  return dominantRouteKind(item);
}

function itemScore(item: AggItem): number {
  return item.rateTotal * 4 + (item.upload + item.download) * 0.01 + item.connCount * 500;
}

/** 按桶均分 + 热度补位选出可见节点，并按 stickyOrder 维持已有卡片相对顺序。 */
function selectAndOrderItems(
  items: AggItem[],
  maxCount: number,
  stickyPrev: string[] | undefined,
): { visible: AggItem[]; hidden: AggItem[]; nextSticky: string[] } {
  if (items.length === 0) {
    return { visible: [], hidden: [], nextSticky: [] };
  }

  let selected: AggItem[];
  let hidden: AggItem[];

  if (items.length <= maxCount) {
    selected = [...items];
    hidden = [];
  } else {
    const buckets: Record<RouteKind, AggItem[]> = { proxy: [], direct: [], reject: [] };
    for (const it of items) {
      buckets[dominantRouteKind(it)].push(it);
    }
    for (const k of ["proxy", "direct", "reject"] as const) {
      buckets[k].sort((a, b) => itemScore(b) - itemScore(a));
    }

    const nonEmpty = (["proxy", "direct", "reject"] as const).filter((k) => buckets[k].length > 0);
    const pickedKeys = new Set<string>();
    const picked: AggItem[] = [];
    const minQuota = maxCount >= 6 ? 2 : 1;

    // 1) 每个活跃路由桶先保证基础展示配额（防止高带宽代理把直连目标全挤进「其他」）
    for (const k of nonEmpty) {
      const take = Math.min(buckets[k].length, minQuota);
      for (let i = 0; i < take && picked.length < maxCount; i++) {
        const it = buckets[k][i];
        if (!pickedKeys.has(it.key)) {
          pickedKeys.add(it.key);
          picked.push(it);
        }
      }
    }

    // 2) 剩余名额按全局活跃度补齐
    const byScore = [...items].sort((a, b) => itemScore(b) - itemScore(a));
    for (const it of byScore) {
      if (picked.length >= maxCount) break;
      if (!pickedKeys.has(it.key)) {
        pickedKeys.add(it.key);
        picked.push(it);
      }
    }

    selected = picked;
    hidden = items.filter((it) => !pickedKeys.has(it.key));
  }

  // 粘性排序：同一路由桶内，保留上次已经在列表里的卡片位置，新出现的排在同桶后方
  const prevIndex = new Map<string, number>();
  if (stickyPrev) {
    stickyPrev.forEach((id, idx) => prevIndex.set(id, idx));
  }

  selected.sort((a, b) => {
    const ba = ROUTE_BUCKET_ORDER[dominantRouteKind(a)];
    const bb = ROUTE_BUCKET_ORDER[dominantRouteKind(b)];
    if (ba !== bb) return ba - bb;

    const ia = prevIndex.get(a.key);
    const ib = prevIndex.get(b.key);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return itemScore(b) - itemScore(a);
  });

  return {
    visible: selected,
    hidden,
    nextSticky: selected.map((it) => it.key),
  };
}

function summarizeHidden(
  id: string,
  kind: FlowNode["kind"],
  hidden: AggItem[],
  unitLabel: string,
): FlowNode {
  let rateUp = 0;
  let rateDown = 0;
  let rateTotal = 0;
  let upload = 0;
  let download = 0;
  let connCount = 0;
  let proxyConns = 0;
  let directConns = 0;
  let rejectConns = 0;
  let proxyRate = 0;
  let directRate = 0;
  let rejectRate = 0;

  for (const h of hidden) {
    rateUp += h.rateUp;
    rateDown += h.rateDown;
    rateTotal += h.rateTotal;
    upload += h.upload;
    download += h.download;
    connCount += h.connCount;
    proxyConns += h.proxyConns;
    directConns += h.directConns;
    rejectConns += h.rejectConns;
    proxyRate += h.proxyRate;
    directRate += h.directRate;
    rejectRate += h.rejectRate;
  }

  return {
    id,
    kind,
    label: `其他 ${hidden.length} 个${unitLabel}`,
    subLabel: `${connCount} 个连接`,
    routeKind: nodeRouteKind({ proxyConns, directConns, rejectConns, proxyRate, directRate, rejectRate }),
    rateUp,
    rateDown,
    rateTotal,
    upload,
    download,
    connCount,
    isOther: true,
    memberKeys: hidden.map((h) => h.key),
  };
}

function createEmptyGraph(): FlowGraphData {
  return {
    sources: [],
    hosts: [],
    exits: [],
    edges: [],
    sourceToHosts: {},
    hostToExits: {},
    hostToSources: {},
    exitToHosts: {},
    exitToSources: {},
    proxyRate: 0,
    directRate: 0,
    rejectRate: 0,
    proxyConns: 0,
    directConns: 0,
    rejectConns: 0,
  };
}

/** 将连接快照聚合为三列拓扑图与边数据。 */
export function buildFlowGraph(
  connections: EnrichedConnection[],
  opts: { maxSources: number; maxHosts: number; maxExits: number; stickyOrder?: StickyOrder },
): FlowGraphData {
  if (connections.length === 0) {
    if (opts.stickyOrder) {
      opts.stickyOrder.sources = [];
      opts.stickyOrder.hosts = [];
      opts.stickyOrder.exits = [];
    }
    return createEmptyGraph();
  }

  const srcMap = new Map<string, AggItem>();
  const hostMap = new Map<string, AggItem>();
  const exitMap = new Map<string, AggItem & { groupRates: Map<string, number> }>();

  let proxyRate = 0;
  let directRate = 0;
  let rejectRate = 0;
  let proxyConns = 0;
  let directConns = 0;
  let rejectConns = 0;

  const bumpRoute = (it: AggItem, c: EnrichedConnection) => {
    it.rateUp += c.rateUp;
    it.rateDown += c.rateDown;
    it.rateTotal += c.rateTotal;
    it.upload += c.upload;
    it.download += c.download;
    it.connCount += 1;
    if (c.routeKind === "proxy") {
      it.proxyConns += 1;
      it.proxyRate += c.rateTotal;
    } else if (c.routeKind === "reject") {
      it.rejectConns += 1;
      it.rejectRate += c.rateTotal;
    } else {
      it.directConns += 1;
      it.directRate += c.rateTotal;
    }
  };

  const makeBlank = (key: string, label: string, subLabel = ""): AggItem => ({
    key,
    label,
    subLabel,
    rateUp: 0,
    rateDown: 0,
    rateTotal: 0,
    upload: 0,
    download: 0,
    connCount: 0,
    proxyConns: 0,
    directConns: 0,
    rejectConns: 0,
    proxyRate: 0,
    directRate: 0,
    rejectRate: 0,
  });

  for (const c of connections) {
    if (c.routeKind === "proxy") {
      proxyConns += 1;
      proxyRate += c.rateTotal;
    } else if (c.routeKind === "reject") {
      rejectConns += 1;
      rejectRate += c.rateTotal;
    } else {
      directConns += 1;
      directRate += c.rateTotal;
    }

    let s = srcMap.get(c.sourceLabel);
    if (!s) {
      s = makeBlank(c.sourceLabel, c.sourceLabel);
      srcMap.set(c.sourceLabel, s);
    }
    bumpRoute(s, c);

    let h = hostMap.get(c.rootHost);
    if (!h) {
      h = makeBlank(c.rootHost, c.rootHost);
      hostMap.set(c.rootHost, h);
    }
    bumpRoute(h, c);

    let e = exitMap.get(c.exitName);
    if (!e) {
      e = { ...makeBlank(c.exitName, c.exitName, c.exitGroup), groupRates: new Map() };
      exitMap.set(c.exitName, e);
    }
    bumpRoute(e, c);
    e.groupRates.set(c.exitGroup, (e.groupRates.get(c.exitGroup) ?? 0) + c.rateTotal + 1);
  }

  for (const e of exitMap.values()) {
    let bestGroup = e.subLabel;
    let bestWeight = -1;
    for (const [grp, weight] of e.groupRates.entries()) {
      if (weight > bestWeight) {
        bestWeight = weight;
        bestGroup = grp;
      }
    }
    e.subLabel = bestGroup;
  }

  const srcPick = selectAndOrderItems(Array.from(srcMap.values()), opts.maxSources, opts.stickyOrder?.sources);
  const hostPick = selectAndOrderItems(Array.from(hostMap.values()), opts.maxHosts, opts.stickyOrder?.hosts);
  const exitPick = selectAndOrderItems(Array.from(exitMap.values()), opts.maxExits, opts.stickyOrder?.exits);

  if (opts.stickyOrder) {
    opts.stickyOrder.sources = srcPick.nextSticky;
    opts.stickyOrder.hosts = hostPick.nextSticky;
    opts.stickyOrder.exits = exitPick.nextSticky;
  }

  const toFlowNodes = (
    pick: { visible: AggItem[]; hidden: AggItem[] },
    kind: FlowNode["kind"],
    otherId: string,
    otherUnit: string,
  ): FlowNode[] => {
    const nodes: FlowNode[] = pick.visible.map((it) => ({
      id: it.key,
      kind,
      label: it.label,
      subLabel: it.subLabel,
      routeKind: nodeRouteKind(it),
      rateUp: it.rateUp,
      rateDown: it.rateDown,
      rateTotal: it.rateTotal,
      upload: it.upload,
      download: it.download,
      connCount: it.connCount,
      memberKeys: [it.key],
    }));
    if (pick.hidden.length > 0) {
      nodes.push(summarizeHidden(otherId, kind, pick.hidden, otherUnit));
    }
    return nodes;
  };

  const sources = toFlowNodes(srcPick, "source", OTHER_SOURCES_ID, "来源");
  const hosts = toFlowNodes(hostPick, "host", OTHER_HOSTS_ID, "网站");
  const exits = toFlowNodes(exitPick, "exit", OTHER_EXITS_ID, "出口");

  const visibleSrcSet = new Set(srcPick.visible.map((x) => x.key));
  const visibleHostSet = new Set(hostPick.visible.map((x) => x.key));
  const visibleExitSet = new Set(exitPick.visible.map((x) => x.key));

  const sourceToHostsMap = new Map<string, Set<string>>();
  const hostToSourcesMap = new Map<string, Set<string>>();
  const hostToExitsMap = new Map<string, Set<string>>();
  const exitToHostsMap = new Map<string, Set<string>>();
  const exitToSourcesMap = new Map<string, Set<string>>();

  const addAdj = (map: Map<string, Set<string>>, k: string, v: string) => {
    let set = map.get(k);
    if (!set) {
      set = new Set();
      map.set(k, set);
    }
    set.add(v);
  };

  const hostRouteAgg = new Map<string, { proxyRate: number; proxyConns: number; directRate: number; directConns: number; rejectRate: number; rejectConns: number }>();
  const hostExitEdges = new Map<string, FlowEdge>();

  for (const c of connections) {
    const sId = visibleSrcSet.has(c.sourceLabel) ? c.sourceLabel : OTHER_SOURCES_ID;
    const hId = visibleHostSet.has(c.rootHost) ? c.rootHost : OTHER_HOSTS_ID;
    const eId = visibleExitSet.has(c.exitName) ? c.exitName : OTHER_EXITS_ID;

    addAdj(sourceToHostsMap, sId, hId);
    addAdj(hostToSourcesMap, hId, sId);
    addAdj(hostToExitsMap, hId, eId);
    addAdj(exitToHostsMap, eId, hId);
    addAdj(exitToSourcesMap, eId, sId);

    let hr = hostRouteAgg.get(hId);
    if (!hr) {
      hr = { proxyRate: 0, proxyConns: 0, directRate: 0, directConns: 0, rejectRate: 0, rejectConns: 0 };
      hostRouteAgg.set(hId, hr);
    }
    if (c.routeKind === "proxy") {
      hr.proxyConns += 1;
      hr.proxyRate += c.rateTotal;
    } else if (c.routeKind === "reject") {
      hr.rejectConns += 1;
      hr.rejectRate += c.rateTotal;
    } else {
      hr.directConns += 1;
      hr.directRate += c.rateTotal;
    }

    const heKey = `${hId}::${eId}::${c.routeKind}`;
    let he = hostExitEdges.get(heKey);
    if (!he) {
      he = {
        id: `he:${heKey}`,
        stage: "host-exit",
        fromId: hId,
        toId: eId,
        routeKind: c.routeKind,
        rateTotal: 0,
        connCount: 0,
      };
      hostExitEdges.set(heKey, he);
    }
    he.rateTotal += c.rateTotal;
    he.connCount += 1;
  }

  const edges: FlowEdge[] = [];

  // 1) 来源 → 分流 Hub
  for (const s of sources) {
    const rk: RouteKind = s.routeKind === "mixed" ? "proxy" : s.routeKind;
    edges.push({
      id: `sh:${s.id}`,
      stage: "src-hub",
      fromId: s.id,
      toId: "__hub__",
      routeKind: rk,
      rateTotal: s.rateTotal,
      connCount: s.connCount,
    });
  }

  // 2) 分流 Hub → 目标域名（若同时存在代理与直连流量，拆出双股蓝/绿流光）
  for (const h of hosts) {
    const hr = hostRouteAgg.get(h.id);
    if (!hr) continue;
    const active: { kind: RouteKind; rate: number; conns: number }[] = [];
    if (hr.proxyConns > 0) active.push({ kind: "proxy", rate: hr.proxyRate, conns: hr.proxyConns });
    if (hr.directConns > 0) active.push({ kind: "direct", rate: hr.directRate, conns: hr.directConns });
    if (hr.rejectConns > 0) active.push({ kind: "reject", rate: hr.rejectRate, conns: hr.rejectConns });

    if (active.length <= 1) {
      const only = active[0] ?? { kind: "proxy" as RouteKind, rate: h.rateTotal, conns: h.connCount };
      edges.push({
        id: `hh:${h.id}:${only.kind}`,
        stage: "hub-host",
        fromId: "__hub__",
        toId: h.id,
        routeKind: only.kind,
        rateTotal: only.rate,
        connCount: only.conns,
        offsetSlot: 0,
      });
    } else {
      const span = active.length - 1;
      active.forEach((branch, idx) => {
        edges.push({
          id: `hh:${h.id}:${branch.kind}`,
          stage: "hub-host",
          fromId: "__hub__",
          toId: h.id,
          routeKind: branch.kind,
          rateTotal: branch.rate,
          connCount: branch.conns,
          offsetSlot: idx - span / 2,
        });
      });
    }
  }

  // 3) 目标域名 → 出口节点
  for (const he of hostExitEdges.values()) {
    edges.push(he);
  }

  // 4) 出口节点 → 右侧出站尾迹
  for (const e of exits) {
    const rk: RouteKind = e.routeKind === "mixed" ? "proxy" : e.routeKind;
    edges.push({
      id: `eo:${e.id}`,
      stage: "exit-out",
      fromId: e.id,
      toId: "__egress__",
      routeKind: rk,
      rateTotal: e.rateTotal,
      connCount: e.connCount,
    });
  }

  const freezeAdj = (map: Map<string, Set<string>>) => {
    const out: Record<string, string[]> = {};
    for (const [k, set] of map.entries()) out[k] = Array.from(set);
    return out;
  };

  return {
    sources,
    hosts,
    exits,
    edges,
    sourceToHosts: freezeAdj(sourceToHostsMap),
    hostToExits: freezeAdj(hostToExitsMap),
    hostToSources: freezeAdj(hostToSourcesMap),
    exitToHosts: freezeAdj(exitToHostsMap),
    exitToSources: freezeAdj(exitToSourcesMap),
    proxyRate,
    directRate,
    rejectRate,
    proxyConns,
    directConns,
    rejectConns,
  };
}

/* ---------------- 模块级共享连接流（页面切换不丢基线速率） ---------------- */

interface RawStreamSnapshot {
  connections: RawConnection[];
  uploadTotal: number;
  downloadTotal: number;
  rates: Map<string, { up: number; down: number }>;
  updatedAt: number;
  hasData: boolean;
}

let latestRaw: RawStreamSnapshot = {
  connections: [],
  uploadTotal: 0,
  downloadTotal: 0,
  rates: new Map(),
  updatedAt: 0,
  hasData: false,
};

let prevBytes = new Map<string, { up: number; down: number }>();
let lastSnapshotAt = 0;
let hasBaseline = false;
let upstreamUnsub: (() => void) | null = null;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
const rawSubscribers = new Set<() => void>();

function notifySubscribers() {
  rawSubscribers.forEach((fn) => fn());
}

function handleSnapshot(snap: ConnectionsSnapshot) {
  const payload = api.parseConnections(snap);
  const conns = payload.connections ?? [];
  const now = Date.now();
  const dt = lastSnapshotAt > 0 ? Math.max(0.25, Math.min(3, (now - lastSnapshotAt) / 1000)) : 1;

  const nextPrev = new Map<string, { up: number; down: number }>();
  const nextRates = new Map<string, { up: number; down: number }>();

  for (const c of conns) {
    nextPrev.set(c.id, { up: c.upload, down: c.download });
    const prev = prevBytes.get(c.id);
    if (prev) {
      nextRates.set(c.id, {
        up: Math.max(0, (c.upload - prev.up) / dt),
        down: Math.max(0, (c.download - prev.down) / dt),
      });
    } else if (hasBaseline) {
      // 基线之后刚冒头的新短连接：只对最近 4 秒内新建的连接计入首帧速率，避免历史长连接突增假峰
      const startMs = c.start ? Date.parse(c.start) : NaN;
      const isFresh = !Number.isFinite(startMs) || now - startMs < 4000;
      nextRates.set(c.id, {
        up: isFresh ? c.upload / dt : 0,
        down: isFresh ? c.download / dt : 0,
      });
    } else {
      nextRates.set(c.id, { up: 0, down: 0 });
    }
  }

  prevBytes = nextPrev;
  lastSnapshotAt = now;
  hasBaseline = true;
  latestRaw = {
    connections: conns,
    uploadTotal: payload.uploadTotal ?? 0,
    downloadTotal: payload.downloadTotal ?? 0,
    rates: nextRates,
    updatedAt: now,
    hasData: true,
  };
  notifySubscribers();
}

function retainUpstream() {
  if (teardownTimer) {
    clearTimeout(teardownTimer);
    teardownTimer = null;
  }
  if (!upstreamUnsub) {
    upstreamUnsub = api.onConnections(handleSnapshot);
  }
}

function releaseUpstreamIfIdle() {
  if (rawSubscribers.size > 0 || !upstreamUnsub) return;
  // 切换页面（仪表盘 ↔ 实时连接）时保留 15s 共享连接基线，免去首帧等待
  teardownTimer = setTimeout(() => {
    teardownTimer = null;
    if (rawSubscribers.size === 0 && upstreamUnsub) {
      upstreamUnsub();
      upstreamUnsub = null;
      hasBaseline = false;
      prevBytes = new Map();
      lastSnapshotAt = 0;
    }
  }, 15_000);
}

/** 乐观移除单条已关闭的连接（点击关闭后流向图与表格同步立刻刷新）。 */
export function removeConnectionLocal(id: string) {
  if (!latestRaw.hasData) return;
  prevBytes.delete(id);
  const nextRates = new Map(latestRaw.rates);
  nextRates.delete(id);
  latestRaw = {
    ...latestRaw,
    connections: latestRaw.connections.filter((c) => c.id !== id),
    rates: nextRates,
  };
  notifySubscribers();
}

/** 乐观清空全部连接。 */
export function clearConnectionsLocal() {
  prevBytes = new Map();
  latestRaw = {
    ...latestRaw,
    connections: [],
    rates: new Map(),
  };
  notifySubscribers();
}

function enrichRawSnapshot(
  raw: RawStreamSnapshot,
  proxyTable?: Record<string, MihomoProxy>,
): ConnectionsState {
  let rateUpTotal = 0;
  let rateDownTotal = 0;
  const connections: EnrichedConnection[] = raw.connections.map((c) => {
    const r = raw.rates.get(c.id) ?? { up: 0, down: 0 };
    rateUpTotal += r.up;
    rateDownTotal += r.down;
    const exit = resolveExitInfo(c.chains, proxyTable);
    return {
      ...c,
      rateUp: r.up,
      rateDown: r.down,
      rateTotal: r.up + r.down,
      rootHost: extractRootHost(c.metadata.host || "", c.metadata.destinationIP || ""),
      sourceLabel: resolveSourceLabel(c),
      exitName: exit.exitName,
      exitGroup: exit.exitGroup,
      routeKind: exit.routeKind,
    };
  });

  return {
    connections,
    uploadTotal: raw.uploadTotal,
    downloadTotal: raw.downloadTotal,
    rateUpTotal,
    rateDownTotal,
    updatedAt: raw.updatedAt,
    hasData: raw.hasData,
  };
}

/** 订阅共享实时连接流并附加速率、主域名与出口信息。 */
export function useConnectionsStream(proxyTable?: Record<string, MihomoProxy>): ConnectionsState {
  const [snap, setSnap] = useState<RawStreamSnapshot>(() => latestRaw);

  useEffect(() => {
    const listener = () => setSnap(latestRaw);
    rawSubscribers.add(listener);
    retainUpstream();
    // 若期间已有最新快照则立即同步一次
    if (latestRaw.updatedAt !== snap.updatedAt) {
      setSnap(latestRaw);
    }
    return () => {
      rawSubscribers.delete(listener);
      releaseUpstreamIfIdle();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return useMemo(() => enrichRawSnapshot(snap, proxyTable), [snap, proxyTable]);
}
