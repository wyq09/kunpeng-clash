import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatBytes, formatRate } from "../format";
import { buildFlowGraph, rateToIntensity } from "../connectionsStream";
import type { EnrichedConnection, FlowEdge, FlowGraphData, FlowNode, RouteKind, StickyOrder } from "../connectionsStream";

/**
 * 实时流量光束拓扑流向图（Hybrid DOM 卡片 + Canvas 2D 三次贝塞尔光束流光）：
 * - 三列布局：来源应用 → 核心分流 Hub → 目标域名 → 出口节点 → 出站尾迹；
 * - 流量大小决定路径线宽、发光强度、光束脉冲频率与飞行速度；
 * - 支持悬停路径追踪与点击锁定筛选；自动适配深色/纯黑/浅色主题与减弱动态效果设置。
 */

export interface FlowSelection {
  kind: "source" | "host" | "exit";
  id: string;
  label: string;
  memberKeys: string[];
}

export interface TrafficFlowProps {
  connections: EnrichedConnection[];
  running: boolean;
  compact?: boolean;
  maxHosts?: number;
  selected?: FlowSelection | null;
  onSelect?: (sel: FlowSelection | null) => void;
  interactiveHint?: string;
}

interface AnchorRect {
  leftX: number;
  rightX: number;
  centerY: number;
}

interface AnchorsSnapshot {
  width: number;
  height: number;
  hubX: number;
  hubY: number;
  nodes: Map<string, AnchorRect>;
}

interface CurvePts {
  x0: number;
  y0: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x3: number;
  y3: number;
}

interface Comet {
  t: number;
  speed: number;
  len: number;
  brightness: number;
}

interface EdgeAnimState {
  intensity: number;
  spawnAcc: number;
  comets: Comet[];
}

interface PaletteColor {
  rgb: string;
  brightRgb: string;
  headRgb: string;
}

interface ThemePalette {
  isDark: boolean;
  idleRail: string;
  dimRail: string;
  hubCoreRgb: string;
  routes: Record<RouteKind, PaletteColor>;
}

const DARK_PALETTE: ThemePalette = {
  isDark: true,
  idleRail: "rgba(148, 163, 184, 0.16)",
  dimRail: "rgba(148, 163, 184, 0.08)",
  hubCoreRgb: "96, 165, 250",
  routes: {
    proxy: { rgb: "59, 130, 246", brightRgb: "96, 165, 250", headRgb: "224, 242, 254" },
    direct: { rgb: "34, 197, 94", brightRgb: "74, 222, 128", headRgb: "220, 252, 231" },
    reject: { rgb: "239, 68, 68", brightRgb: "248, 113, 113", headRgb: "254, 226, 226" },
  },
};

const LIGHT_PALETTE: ThemePalette = {
  isDark: false,
  idleRail: "rgba(15, 23, 42, 0.11)",
  dimRail: "rgba(15, 23, 42, 0.05)",
  hubCoreRgb: "37, 99, 235",
  routes: {
    proxy: { rgb: "37, 99, 235", brightRgb: "59, 130, 246", headRgb: "255, 255, 255" },
    direct: { rgb: "22, 163, 74", brightRgb: "34, 197, 94", headRgb: "255, 255, 255" },
    reject: { rgb: "220, 38, 38", brightRgb: "239, 68, 68", headRgb: "255, 255, 255" },
  },
};

function readIsDarkTheme(): boolean {
  try {
    return document.documentElement.dataset.theme !== "light";
  } catch {
    return true;
  }
}

function evalCubic(c: CurvePts, t: number): { x: number; y: number } {
  const u = 1 - t;
  const uu = u * u;
  const tt = t * t;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * c.x0 + 3 * uu * t * c.cx1 + 3 * u * tt * c.cx2 + ttt * c.x3,
    y: uuu * c.y0 + 3 * uu * t * c.cy1 + 3 * u * tt * c.cy2 + ttt * c.y3,
  };
}

function computeEdgeCurve(
  edge: FlowEdge,
  anchors: AnchorsSnapshot,
  exitIndexMap: Map<string, { idx: number; total: number }>,
): CurvePts | null {
  if (edge.stage === "src-hub") {
    const s = anchors.nodes.get(`source:${edge.fromId}`);
    if (!s) return null;
    const x0 = s.rightX;
    const y0 = s.centerY;
    const x3 = anchors.hubX;
    const y3 = anchors.hubY;
    const dx = Math.max(20, x3 - x0);
    return { x0, y0, cx1: x0 + dx * 0.55, cy1: y0, cx2: x3 - dx * 0.35, cy2: y3, x3, y3 };
  }

  if (edge.stage === "hub-host") {
    const h = anchors.nodes.get(`host:${edge.toId}`);
    if (!h) return null;
    const x0 = anchors.hubX;
    const y0 = anchors.hubY;
    const x3 = h.leftX;
    const y3 = h.centerY + (edge.offsetSlot ?? 0) * 5;
    const dx = Math.max(20, x3 - x0);
    return { x0, y0, cx1: x0 + dx * 0.38, cy1: y0, cx2: x3 - dx * 0.55, cy2: y3, x3, y3 };
  }

  if (edge.stage === "host-exit") {
    const h = anchors.nodes.get(`host:${edge.fromId}`);
    const e = anchors.nodes.get(`exit:${edge.toId}`);
    if (!h || !e) return null;
    const x0 = h.rightX;
    const y0 = h.centerY;
    const x3 = e.leftX;
    const y3 = e.centerY;
    const dx = Math.max(20, x3 - x0);
    return { x0, y0, cx1: x0 + dx * 0.5, cy1: y0, cx2: x3 - dx * 0.5, cy2: y3, x3, y3 };
  }

  // exit-out
  const e = anchors.nodes.get(`exit:${edge.fromId}`);
  if (!e) return null;
  const meta = exitIndexMap.get(edge.fromId) ?? { idx: 0, total: 1 };
  const spread = (meta.idx - (meta.total - 1) / 2) * 8;
  const x0 = e.rightX;
  const y0 = e.centerY;
  const x3 = anchors.width + 2;
  const y3 = e.centerY + spread;
  const dx = Math.max(18, x3 - x0);
  return { x0, y0, cx1: x0 + dx * 0.5, cy1: y0, cx2: x3 - dx * 0.4, cy2: y3, x3, y3 };
}

function strokeCurve(ctx: CanvasRenderingContext2D, c: CurvePts) {
  ctx.beginPath();
  ctx.moveTo(c.x0, c.y0);
  ctx.bezierCurveTo(c.cx1, c.cy1, c.cx2, c.cy2, c.x3, c.y3);
  ctx.stroke();
}

function drawComet(
  ctx: CanvasRenderingContext2D,
  c: CurvePts,
  comet: Comet,
  color: PaletteColor,
  isDark: boolean,
  edgeIntensity: number,
  isExitTrail: boolean,
  alphaScale: number,
) {
  const headT = comet.t;
  const tailT = comet.t - comet.len;
  const tStart = Math.max(0, tailT);
  const tEnd = Math.min(1, headT);
  if (tEnd <= tStart + 0.005) return;

  const steps = 10;
  const pts: { x: number; y: number; frac: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const u = tStart + ((tEnd - tStart) * i) / steps;
    const pt = evalCubic(c, u);
    // 沿实际尾→头位置计算 0..1 渐强
    const frac = Math.max(0, Math.min(1, (u - tailT) / Math.max(0.01, headT - tailT)));
    pts.push({ x: pt.x, y: pt.y, frac });
  }

  const exitFade = (x: number) => {
    if (!isExitTrail) return 1;
    const span = Math.max(12, c.x3 - c.x0);
    return Math.max(0, Math.min(1, 1 - (x - c.x0) / span));
  };

  ctx.lineCap = "round";

  // 1) 外层柔和光晕带
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const f = b.frac;
    const fade = exitFade(b.x) * alphaScale;
    const glowAlpha = (isDark ? 0.28 : 0.16) * Math.pow(f, 1.5) * comet.brightness * fade;
    if (glowAlpha <= 0.005) continue;
    ctx.strokeStyle = `rgba(${color.brightRgb}, ${glowAlpha.toFixed(3)})`;
    ctx.lineWidth = 1.4 + f * (4.5 + edgeIntensity * 2.5);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  // 2) 高亮内束（从尾透明渐亮到头部高光）
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const f = b.frac;
    const fade = exitFade(b.x) * alphaScale;
    const beamAlpha = 0.92 * Math.pow(f, 1.3) * comet.brightness * fade;
    if (beamAlpha <= 0.01) continue;
    ctx.strokeStyle =
      f > 0.72
        ? `rgba(${color.headRgb}, ${beamAlpha.toFixed(3)})`
        : `rgba(${color.brightRgb}, ${beamAlpha.toFixed(3)})`;
    ctx.lineWidth = 0.9 + f * (1.8 + edgeIntensity * 0.9);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  // 3) 头部高亮光点（未离开终点前绘制）
  if (headT > 0.01 && headT <= 1.02) {
    const head = pts[pts.length - 1];
    const fade = exitFade(head.x) * alphaScale;
    if (fade > 0.05) {
      const rGlow = 7.5 + edgeIntensity * 3.5;
      const g = ctx.createRadialGradient(head.x, head.y, 0.5, head.x, head.y, rGlow);
      g.addColorStop(0, `rgba(${color.headRgb}, ${(0.95 * fade).toFixed(3)})`);
      g.addColorStop(0.42, `rgba(${color.brightRgb}, ${(0.52 * fade).toFixed(3)})`);
      g.addColorStop(1, `rgba(${color.rgb}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(head.x, head.y, rGlow, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawBloomDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  rgb: string,
  alpha: number,
  coreRgb?: string,
) {
  if (alpha <= 0.01) return;
  const grad = ctx.createRadialGradient(x, y, 0.5, x, y, radius);
  grad.addColorStop(0, `rgba(${coreRgb ?? rgb}, ${Math.min(1, alpha).toFixed(3)})`);
  grad.addColorStop(0.45, `rgba(${rgb}, ${(alpha * 0.45).toFixed(3)})`);
  grad.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

/** 计算当前悬停/选中节点关联的节点集合与高亮判定。 */
function computeFocusSets(
  focus: { kind: "source" | "host" | "exit"; id: string } | null,
  graph: FlowGraphData,
): {
  sources: Set<string>;
  hosts: Set<string>;
  exits: Set<string>;
} | null {
  if (!focus) return null;
  const sources = new Set<string>();
  const hosts = new Set<string>();
  const exits = new Set<string>();

  if (focus.kind === "source") {
    sources.add(focus.id);
    for (const h of graph.sourceToHosts[focus.id] ?? []) hosts.add(h);
    for (const e of graph.exits) {
      if ((graph.exitToSources[e.id] ?? []).includes(focus.id)) exits.add(e.id);
    }
  } else if (focus.kind === "host") {
    hosts.add(focus.id);
    for (const s of graph.hostToSources[focus.id] ?? []) sources.add(s);
    for (const e of graph.hostToExits[focus.id] ?? []) exits.add(e);
  } else {
    exits.add(focus.id);
    for (const h of graph.exitToHosts[focus.id] ?? []) hosts.add(h);
    for (const s of graph.exitToSources[focus.id] ?? []) sources.add(s);
  }

  return { sources, hosts, exits };
}

function isEdgeFocused(
  edge: FlowEdge,
  focusSets: { sources: Set<string>; hosts: Set<string>; exits: Set<string> } | null,
): boolean {
  if (!focusSets) return true;
  if (edge.stage === "src-hub") return focusSets.sources.has(edge.fromId);
  if (edge.stage === "hub-host") return focusSets.hosts.has(edge.toId);
  if (edge.stage === "host-exit") return focusSets.hosts.has(edge.fromId) && focusSets.exits.has(edge.toId);
  return focusSets.exits.has(edge.fromId);
}

export default function TrafficFlow({
  connections,
  running,
  compact = false,
  maxHosts,
  selected = null,
  onSelect,
  interactiveHint,
}: TrafficFlowProps) {
  const stickyRef = useRef<StickyOrder>({ sources: [], hosts: [], exits: [] });
  const graph = useMemo(
    () =>
      buildFlowGraph(connections, {
        maxSources: compact ? 5 : 6,
        maxHosts: maxHosts ?? (compact ? 6 : 9),
        maxExits: compact ? 4 : 6,
        stickyOrder: stickyRef.current,
      }),
    [connections, compact, maxHosts],
  );

  const [hovered, setHovered] = useState<{ kind: "source" | "host" | "exit"; id: string } | null>(null);
  const [isDark, setIsDark] = useState<boolean>(readIsDarkTheme);

  useEffect(() => {
    const obs = new MutationObserver(() => setIsDark(readIsDarkTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  // 若选中的节点已从当前连接图中消失，不强行清除父级筛选，仅视觉回退；若图全空可忽略
  const activeFocus = useMemo(() => {
    if (hovered) return hovered;
    if (selected) return { kind: selected.kind, id: selected.id };
    return null;
  }, [hovered, selected]);

  const focusSets = useMemo(() => computeFocusSets(activeFocus, graph), [activeFocus, graph]);

  const inspectedNode = useMemo(() => {
    if (!activeFocus) return null;
    const list =
      activeFocus.kind === "source" ? graph.sources : activeFocus.kind === "host" ? graph.hosts : graph.exits;
    return list.find((n) => n.id === activeFocus.id) ?? null;
  }, [activeFocus, graph]);

  // DOM 锚点测量
  const innerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const nodeElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const anchorsRef = useRef<AnchorsSnapshot | null>(null);

  const setNodeRef = useCallback(
    (kind: FlowNode["kind"], id: string) => (el: HTMLElement | null) => {
      const key = `${kind}:${id}`;
      if (el) nodeElsRef.current.set(key, el);
      else nodeElsRef.current.delete(key);
    },
    [],
  );

  // 最新绘制依赖存入 ref，确保 RAF 循环不随每秒数据重启
  const drawDataRef = useRef({
    graph,
    focusSets,
    isDark,
    running,
  });
  drawDataRef.current = { graph, focusSets, isDark, running };

  const edgeStatesRef = useRef<Map<string, EdgeAnimState>>(new Map());

  const syncCanvasResolution = useCallback((w: number, h: number) => {
    const canvas = canvasRef.current;
    if (!canvas || w <= 0 || h <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
  }, []);

  const measureAnchors = useCallback(() => {
    const inner = innerRef.current;
    if (!inner) {
      anchorsRef.current = null;
      return;
    }
    const base = inner.getBoundingClientRect();
    if (base.width <= 0 || base.height <= 0) return;

    syncCanvasResolution(base.width, base.height);

    const nodes = new Map<string, AnchorRect>();
    let maxSrcRight = 0;
    let hasSrc = false;
    let minHostLeft = base.width;
    let minHostY = base.height;
    let maxHostY = 0;
    let hasHost = false;

    for (const [key, el] of nodeElsRef.current.entries()) {
      if (!el.isConnected) {
        nodeElsRef.current.delete(key);
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const leftX = r.left - base.left;
      const rightX = r.right - base.left;
      const centerY = r.top - base.top + r.height / 2;
      nodes.set(key, { leftX, rightX, centerY });

      if (key.startsWith("source:")) {
        hasSrc = true;
        maxSrcRight = Math.max(maxSrcRight, rightX);
      } else if (key.startsWith("host:")) {
        hasHost = true;
        minHostLeft = Math.min(minHostLeft, leftX);
        minHostY = Math.min(minHostY, centerY);
        maxHostY = Math.max(maxHostY, centerY);
      }
    }

    const hubX =
      hasSrc && hasHost
        ? maxSrcRight + (minHostLeft - maxSrcRight) * 0.44
        : base.width * 0.27;
    const hubY = hasHost ? (minHostY + maxHostY) / 2 : base.height * 0.5;

    anchorsRef.current = {
      width: base.width,
      height: base.height,
      hubX,
      hubY,
      nodes,
    };
  }, [syncCanvasResolution]);

  const layoutKey = useMemo(
    () =>
      `${graph.sources.map((n) => n.id).join(",")}||${graph.hosts.map((n) => n.id).join(",")}||${graph.exits.map((n) => n.id).join(",")}`,
    [graph],
  );

  useLayoutEffect(() => {
    measureAnchors();
  }, [layoutKey, compact, running, measureAnchors]);

  useEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measureAnchors());
      ro.observe(inner);
    }
    window.addEventListener("resize", measureAnchors);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measureAnchors);
    };
  }, [measureAnchors]);

  // 单帧绘制函数（同时服务 60fps RAF 与 prefers-reduced-motion 静态模式）
  const renderFrame = useCallback((dt: number, animateComets: boolean) => {
    const canvas = canvasRef.current;
    const anchors = anchorsRef.current;
    if (!canvas || !anchors || anchors.width <= 0 || anchors.height <= 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const { graph: curGraph, focusSets: curFocus, isDark: darkMode, running: isRunning } = drawDataRef.current;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, anchors.width, anchors.height);

    if (!isRunning || curGraph.edges.length === 0) {
      edgeStatesRef.current.clear();
      return;
    }

    const palette = darkMode ? DARK_PALETTE : LIGHT_PALETTE;
    const exitIndexMap = new Map<string, { idx: number; total: number }>();
    curGraph.exits.forEach((e, idx) => exitIndexMap.set(e.id, { idx, total: curGraph.exits.length }));

    // 1) 更新每条边的平滑光强与光束粒子
    const activeEdgeIds = new Set<string>();
    const edgeStates = edgeStatesRef.current;
    const prepared: {
      edge: FlowEdge;
      curve: CurvePts;
      state: EdgeAnimState;
      focused: boolean;
    }[] = [];

    for (const edge of curGraph.edges) {
      activeEdgeIds.add(edge.id);
      const curve = computeEdgeCurve(edge, anchors, exitIndexMap);
      if (!curve) continue;

      let st = edgeStates.get(edge.id);
      if (!st) {
        st = { intensity: rateToIntensity(edge.rateTotal), spawnAcc: 0, comets: [] };
        edgeStates.set(edge.id, st);
      }

      const targetIntensity = rateToIntensity(edge.rateTotal);
      const lerp = Math.min(1, dt * 5.5);
      st.intensity += (targetIntensity - st.intensity) * lerp;

      if (animateComets) {
        if (edge.rateTotal > 0) {
          const interval = Math.max(0.28, 2.05 - targetIntensity * 1.7);
          const speed = (0.45 + targetIntensity * 0.78) * (edge.stage === "exit-out" ? 1.45 : 1);
          const len = 0.16 + targetIntensity * 0.14;

          if (st.comets.length === 0 && st.spawnAcc === 0) {
            // 新起流量首帧立即发出一束光，避免等待完整间隔
            st.comets.push({ t: 0.03, speed, len, brightness: 0.8 + targetIntensity * 0.25 });
            st.spawnAcc = 0;
          } else {
            st.spawnAcc += dt;
            if (st.spawnAcc >= interval && st.comets.length < 5) {
              st.spawnAcc %= interval;
              st.comets.push({
                t: 0,
                speed: speed * (0.94 + Math.random() * 0.12),
                len,
                brightness: 0.78 + targetIntensity * 0.28,
              });
            }
          }
        } else {
          st.spawnAcc = 0;
        }

        // 推进在途光束并回收已越过终点的粒子
        for (let i = st.comets.length - 1; i >= 0; i--) {
          const cm = st.comets[i];
          cm.t += cm.speed * dt;
          if (cm.t - cm.len > 1.04) {
            st.comets.splice(i, 1);
          }
        }
      } else {
        st.comets.length = 0;
      }

      prepared.push({
        edge,
        curve,
        state: st,
        focused: isEdgeFocused(edge, curFocus),
      });
    }

    for (const key of edgeStates.keys()) {
      if (!activeEdgeIds.has(key)) edgeStates.delete(key);
    }

    // 2) 绘制底轨：先非聚焦/空闲静态灰轨，再绘制活跃/聚焦彩色光轨
    for (const item of prepared) {
      if (item.focused && (item.state.intensity > 0.02 || curFocus !== null)) continue;
      ctx.strokeStyle = curFocus ? palette.dimRail : palette.idleRail;
      ctx.lineWidth = 1.1;
      if (item.edge.stage === "exit-out") {
        const g = ctx.createLinearGradient(item.curve.x0, 0, item.curve.x3, 0);
        g.addColorStop(0, curFocus ? palette.dimRail : palette.idleRail);
        g.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.strokeStyle = g;
      }
      strokeCurve(ctx, item.curve);
    }

    // 活跃或聚焦路径
    for (const item of prepared) {
      if (!item.focused && curFocus) continue;
      if (item.state.intensity <= 0.02 && !curFocus) continue;

      const color = palette.routes[item.edge.routeKind];
      const inten = curFocus && item.focused ? Math.max(0.45, item.state.intensity) : item.state.intensity;
      const baseAlpha = 0.24 + inten * 0.56;
      const width = 1.25 + inten * 1.9;

      // 柔和底辉
      if (item.edge.stage !== "exit-out") {
        ctx.strokeStyle = `rgba(${color.rgb}, ${(0.12 * inten).toFixed(3)})`;
        ctx.lineWidth = width + 4.5;
        strokeCurve(ctx, item.curve);
      }

      // 主光轨
      if (item.edge.stage === "exit-out") {
        const g = ctx.createLinearGradient(item.curve.x0, 0, item.curve.x3, 0);
        g.addColorStop(0, `rgba(${color.brightRgb}, ${baseAlpha.toFixed(3)})`);
        g.addColorStop(1, `rgba(${color.rgb}, 0)`);
        ctx.strokeStyle = g;
      } else {
        ctx.strokeStyle = `rgba(${color.brightRgb}, ${baseAlpha.toFixed(3)})`;
      }
      ctx.lineWidth = width;
      strokeCurve(ctx, item.curve);
    }

    // 3) 绘制流动光束脉冲（深色下启用 optical lighter 叠加发光）
    if (animateComets) {
      const prevComp = ctx.globalCompositeOperation;
      if (palette.isDark) ctx.globalCompositeOperation = "lighter";

      for (const item of prepared) {
        if (item.state.comets.length === 0) continue;
        const alphaScale = curFocus ? (item.focused ? 1 : 0.16) : 1;
        const color = palette.routes[item.edge.routeKind];
        const isExitTrail = item.edge.stage === "exit-out";
        for (const comet of item.state.comets) {
          drawComet(
            ctx,
            item.curve,
            comet,
            color,
            palette.isDark,
            item.state.intensity,
            isExitTrail,
            alphaScale,
          );
        }
      }

      // 4) 汇流点 & 出口左端口光学节点辉光
      const totalRate = curGraph.proxyRate + curGraph.directRate + curGraph.rejectRate;
      const hubInten = rateToIntensity(totalRate);
      if (anchors.nodes.size > 0) {
        drawBloomDot(
          ctx,
          anchors.hubX,
          anchors.hubY,
          12 + hubInten * 8,
          palette.hubCoreRgb,
          0.18 + hubInten * 0.45,
          "224, 242, 254",
        );
      }

      // 出口左侧端口汇流点发光
      for (const e of curGraph.exits) {
        const rect = anchors.nodes.get(`exit:${e.id}`);
        if (!rect) continue;
        const eInten = rateToIntensity(e.rateTotal);
        if (eInten <= 0.02 && !(curFocus && curFocus.exits.has(e.id))) continue;
        const rk: RouteKind = e.routeKind === "mixed" ? "proxy" : e.routeKind;
        const c = palette.routes[rk];
        const portAlpha = curFocus && !curFocus.exits.has(e.id) ? 0.12 : 0.35 + eInten * 0.55;
        drawBloomDot(ctx, rect.leftX, rect.centerY, 8 + eInten * 6, c.brightRgb, portAlpha, c.headRgb);
      }

      // 域名右侧出站端点微光点
      for (const h of curGraph.hosts) {
        const rect = anchors.nodes.get(`host:${h.id}`);
        if (!rect) continue;
        const hInten = rateToIntensity(h.rateTotal);
        if (hInten <= 0.02) continue;
        const rk: RouteKind = h.routeKind === "mixed" ? "proxy" : h.routeKind;
        const c = palette.routes[rk];
        const dim = curFocus && !curFocus.hosts.has(h.id) ? 0.2 : 1;
        drawBloomDot(ctx, rect.rightX, rect.centerY, 5 + hInten * 3, c.brightRgb, (0.4 + hInten * 0.4) * dim, c.headRgb);
      }

      ctx.globalCompositeOperation = prevComp;
    }
  }, []);

  // 动画主循环（不可见页签暂停；减弱动态模式绘制静态帧）
  useEffect(() => {
    const empty = !running || graph.edges.length === 0;
    if (empty) {
      renderFrame(0.016, false);
      return;
    }

    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduceMotion) {
      renderFrame(0.016, false);
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();

    const loop = (now: number) => {
      if (!document.hidden) {
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
        renderFrame(dt, true);
      }
      lastTs = now;
      rafId = requestAnimationFrame(loop);
    };

    const onVis = () => {
      if (!document.hidden) lastTs = performance.now();
    };
    document.addEventListener("visibilitychange", onVis);
    rafId = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [running, graph.edges.length, renderFrame]);

  // 静态重绘兜底（悬停切换或减弱动态下刷新一帧）
  useEffect(() => {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduceMotion) renderFrame(0.016, false);
  }, [focusSets, isDark, graph, renderFrame]);

  const handleNodeClick = (node: FlowNode) => {
    if (!onSelect) return;
    if (selected && selected.kind === node.kind && selected.id === node.id) {
      onSelect(null);
    } else {
      onSelect({
        kind: node.kind,
        id: node.id,
        label: node.label,
        memberKeys: node.memberKeys,
      });
    }
  };

  const renderCardStateClass = (kind: FlowNode["kind"], node: FlowNode) => {
    const isSel = selected?.kind === kind && selected.id === node.id;
    const isFocused =
      !focusSets ||
      (kind === "source"
        ? focusSets.sources.has(node.id)
        : kind === "host"
          ? focusSets.hosts.has(node.id)
          : focusSets.exits.has(node.id));
    const glow = rateToIntensity(node.rateTotal);
    const routeCls = `route-${node.routeKind}`;
    return {
      className: `flow-node flow-node-${kind} ${routeCls}${glow > 0.02 ? " active" : ""}${isSel ? " selected" : ""}${!isFocused ? " dimmed" : ""}`,
      style: { "--glow": glow.toFixed(3) } as React.CSSProperties,
    };
  };

  const totalRate = graph.proxyRate + graph.directRate + graph.rejectRate;

  return (
    <div className={`flow-stage${compact ? " compact" : ""}${onSelect ? " selectable" : ""}`}>
      {/* 顶部路由图例 & 实时速率摘要 */}
      <div className="flow-topbar">
        <div className="flow-legend">
          <span className="flow-legend-item">
            <span className="flow-legend-dot proxy" />
            <span>代理</span>
            <span className="flow-legend-val">
              {graph.proxyRate > 0 ? formatRate(graph.proxyRate) : `${graph.proxyConns} 连接`}
            </span>
          </span>
          <span className="flow-legend-item">
            <span className="flow-legend-dot direct" />
            <span>直连</span>
            <span className="flow-legend-val">
              {graph.directRate > 0 ? formatRate(graph.directRate) : `${graph.directConns} 连接`}
            </span>
          </span>
          {graph.rejectConns > 0 && (
            <span className="flow-legend-item">
              <span className="flow-legend-dot reject" />
              <span>拦截</span>
              <span className="flow-legend-val">
                {graph.rejectRate > 0 ? formatRate(graph.rejectRate) : `${graph.rejectConns} 连接`}
              </span>
            </span>
          )}
        </div>
        <div className="flow-topbar-right">
          {running && connections.length > 0 && (
            <span className="flow-total-rate">
              {totalRate > 0 ? `总流向速率 ${formatRate(totalRate)}` : `${connections.length} 活跃连接`}
            </span>
          )}
        </div>
      </div>

      {/* 中部三列拓扑画布 */}
      {!running ? (
        <div className="flow-empty">内核未运行 · 连接后实时呈现流量流向</div>
      ) : connections.length === 0 ? (
        <div className="flow-empty">暂无活跃连接 · 产生网络访问后将自动展示流向</div>
      ) : (
        <div className="flow-viewport">
          <div className="flow-inner" ref={innerRef}>
            <canvas ref={canvasRef} className="flow-canvas" aria-hidden />
            <div className="flow-columns">
              {/* 第 1 列：来源应用 */}
              <div className="flow-col flow-col-sources">
                {graph.sources.map((s) => {
                  const st = renderCardStateClass("source", s);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      ref={setNodeRef("source", s.id)}
                      className={st.className}
                      style={st.style}
                      title={s.label}
                      onMouseEnter={() => setHovered({ kind: "source", id: s.id })}
                      onMouseLeave={() => setHovered((cur) => (cur?.kind === "source" && cur.id === s.id ? null : cur))}
                      onClick={() => handleNodeClick(s)}
                    >
                      <span className={`flow-dot ${s.routeKind}${s.rateTotal > 0 ? " lit" : ""}`} />
                      <span className="flow-node-body">
                        <span className="flow-node-title">{s.label}</span>
                        <span className="flow-node-sub">
                          {s.rateTotal > 0 ? formatRate(s.rateTotal) : `${s.connCount} 个连接`}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="flow-spacer" aria-hidden />

              {/* 第 2 列：目标网站 / IP */}
              <div className="flow-col flow-col-hosts">
                {graph.hosts.map((h) => {
                  const st = renderCardStateClass("host", h);
                  return (
                    <button
                      key={h.id}
                      type="button"
                      ref={setNodeRef("host", h.id)}
                      className={st.className}
                      style={st.style}
                      title={h.label}
                      onMouseEnter={() => setHovered({ kind: "host", id: h.id })}
                      onMouseLeave={() => setHovered((cur) => (cur?.kind === "host" && cur.id === h.id ? null : cur))}
                      onClick={() => handleNodeClick(h)}
                    >
                      <span className={`flow-dot ${h.routeKind}${h.rateTotal > 0 ? " lit" : ""}`} />
                      <span className="flow-node-body">
                        <span className="flow-node-title">{h.label}</span>
                        <span className="flow-node-sub">
                          {h.rateTotal > 0 ? formatRate(h.rateTotal) : `${h.connCount} 个连接`}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="flow-spacer" aria-hidden />

              {/* 第 3 列：出口节点 / 直连 */}
              <div className="flow-col flow-col-exits">
                {graph.exits.map((e) => {
                  const st = renderCardStateClass("exit", e);
                  return (
                    <button
                      key={e.id}
                      type="button"
                      ref={setNodeRef("exit", e.id)}
                      className={st.className}
                      style={st.style}
                      title={`${e.label} · ${e.subLabel}`}
                      onMouseEnter={() => setHovered({ kind: "exit", id: e.id })}
                      onMouseLeave={() => setHovered((cur) => (cur?.kind === "exit" && cur.id === e.id ? null : cur))}
                      onClick={() => handleNodeClick(e)}
                    >
                      <span className="flow-node-body">
                        <span className="flow-node-title">{e.label}</span>
                        <span className="flow-node-sub">
                          {e.subLabel} · {e.rateTotal > 0 ? formatRate(e.rateTotal) : `${e.connCount} 个连接`}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 底部检视栏（固定高度，避免卡片跳动） */}
      <div className="flow-footbar">
        {inspectedNode ? (
          <div className="flow-footbar-detail">
            <span className="flow-footbar-name">{inspectedNode.label}</span>
            <span className="flow-footbar-sep">·</span>
            <span>{inspectedNode.connCount} 个连接</span>
            <span className="flow-footbar-sep">·</span>
            <span>
              ↓ {formatRate(inspectedNode.rateDown)} ↑ {formatRate(inspectedNode.rateUp)}
            </span>
            <span className="flow-footbar-sep">·</span>
            <span>累计 {formatBytes(inspectedNode.download + inspectedNode.upload)}</span>
            {selected && onSelect && (
              <button type="button" className="flow-footbar-clear" onClick={() => onSelect(null)}>
                清除锁定
              </button>
            )}
          </div>
        ) : (
          <div className="flow-footbar-hint">
            <span>
              {connections.length > 0
                ? `${connections.length} 条连接 · 悬停节点追踪流向${onSelect ? "，点击锁定筛选明细" : ""}`
                : "等待连接数据"}
            </span>
            {interactiveHint && <span className="dim">{interactiveHint}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
