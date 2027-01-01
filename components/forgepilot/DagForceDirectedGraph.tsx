'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { buildDagForceGraphData } from '@/lib/forgepilot/engine';
import type {
  AgentDefinition,
  DagForceGraphData,
  DagForceLink,
  DagForceNode,
  NavigationTabId,
  OrchestrationTask,
} from '@/lib/forgepilot/types';
import {
  ArrowRight,
  GitBranch,
  Maximize2,
  Play,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

interface DagForceDirectedGraphProps {
  tasks: OrchestrationTask[];
  agents: AgentDefinition[];
  isRunningBuild: boolean;
  onNavigate?: (tab: NavigationTabId) => void;
}

interface SimNode extends DagForceNode, d3.SimulationNodeDatum {
  x: number;
  y: number;
  fx?: number | null;
  fy?: number | null;
}

interface SimLink extends d3.SimulationLinkDatum<SimNode> {
  id: string;
  sourceId: string;
  targetId: string;
  sourceWave: number;
  targetWave: number;
  isCriticalEdge: boolean;
}

interface PositionedEdge {
  id: string;
  sourceId: string;
  targetId: string;
  sourceWave: number;
  targetWave: number;
  isCriticalEdge: boolean;
  sourceNode: SimNode;
  targetNode: SimNode;
}

const CANVAS_WIDTH = 920;
const CANVAS_HEIGHT = 500;

const WAVE_TITLES: Record<number, string> = {
  1: 'W1 · Planning',
  2: 'W2 · Architecture',
  3: 'W3 · Synthesis',
  4: 'W4 · Verification',
  5: 'W5 · Review Gate',
};

function getWaveTargetX(wave: number): number {
  const clamped = Math.max(1, Math.min(5, wave));
  const paddingX = 110;
  const usableWidth = CANVAS_WIDTH - paddingX * 2;
  return paddingX + ((clamped - 1) / 4) * usableWidth;
}

function clampX(x: number): number {
  return Math.max(76, Math.min(CANVAS_WIDTH - 76, x));
}

function clampY(y: number): number {
  return Math.max(54, Math.min(CANVAS_HEIGHT - 54, y));
}

function computeSettledForceLayout(
  graphData: DagForceGraphData,
  layoutMode: 'wave-guided' | 'free-force',
  reheatIteration: number
): { nodes: SimNode[]; links: SimLink[] } {
  const nodesByWave = new Map<number, DagForceNode[]>();
  for (const n of graphData.nodes) {
    const list = nodesByWave.get(n.wave) ?? [];
    list.push(n);
    nodesByWave.set(n.wave, list);
  }

  // Deterministic jitter offset when user clicks Re-Solve Forces
  const jitterOffset = (reheatIteration % 5) * 6;

  const simNodes: SimNode[] = graphData.nodes.map((node, i) => {
    const wavePeers = nodesByWave.get(node.wave) ?? [node];
    const indexInWave = Math.max(
      0,
      wavePeers.findIndex((p) => p.id === node.id)
    );
    const countInWave = wavePeers.length;
    const targetX =
      getWaveTargetX(node.wave) + (i % 2 === 0 ? jitterOffset : -jitterOffset);
    const verticalSpan = Math.min(360, countInWave * 88);
    const startY = (CANVAS_HEIGHT - verticalSpan) / 2;
    const targetY =
      countInWave <= 1
        ? CANVAS_HEIGHT / 2
        : startY + (indexInWave / (countInWave - 1)) * verticalSpan;

    return {
      ...node,
      x: targetX,
      y: targetY,
    };
  });

  const nodeById = new Map(simNodes.map((n) => [n.id, n]));
  const simLinks: SimLink[] = graphData.links
    .filter((l) => nodeById.has(l.sourceId) && nodeById.has(l.targetId))
    .map((l: DagForceLink) => ({
      ...l,
      source: nodeById.get(l.sourceId)!,
      target: nodeById.get(l.targetId)!,
    }));

  const simulation = d3
    .forceSimulation<SimNode>(simNodes)
    .force(
      'link',
      d3
        .forceLink<SimNode, SimLink>(simLinks)
        .id((d) => d.id)
        .distance(layoutMode === 'wave-guided' ? 145 : 130)
        .strength(layoutMode === 'wave-guided' ? 0.32 : 0.55)
    )
    .force(
      'charge',
      d3
        .forceManyBody<SimNode>()
        .strength(layoutMode === 'wave-guided' ? -360 : -520)
    )
    .force('collide', d3.forceCollide<SimNode>().radius(50).iterations(3));

  if (layoutMode === 'wave-guided') {
    simulation
      .force(
        'x',
        d3.forceX<SimNode>((d) => getWaveTargetX(d.wave)).strength(0.88)
      )
      .force(
        'y',
        d3
          .forceY<SimNode>((d) => {
            const wavePeers = nodesByWave.get(d.wave) ?? [d];
            const idx = Math.max(
              0,
              wavePeers.findIndex((p) => p.id === d.id)
            );
            const count = wavePeers.length;
            if (count <= 1) return CANVAS_HEIGHT / 2;
            const span = Math.min(360, count * 88);
            const top = (CANVAS_HEIGHT - span) / 2;
            return top + (idx / (count - 1)) * span;
          })
          .strength(0.45)
      );
  } else {
    simulation
      .force('center', d3.forceCenter(CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2))
      .force(
        'x',
        d3.forceX<SimNode>((d) => getWaveTargetX(d.wave)).strength(0.18)
      )
      .force('y', d3.forceY<SimNode>(CANVAS_HEIGHT / 2).strength(0.14));
  }

  simulation.stop();
  simulation.tick(100);

  for (const n of simNodes) {
    n.x = clampX(n.x);
    n.y = clampY(n.y);
  }

  return { nodes: simNodes, links: simLinks };
}

export function DagForceDirectedGraph({
  tasks,
  agents,
  isRunningBuild,
  onNavigate,
}: DagForceDirectedGraphProps) {
  const graphData = useMemo(
    () => buildDagForceGraphData(tasks, agents),
    [tasks, agents]
  );

  const [layoutMode, setLayoutMode] = useState<'wave-guided' | 'free-force'>(
    'wave-guided'
  );
  const [highlightCriticalOnly, setHighlightCriticalOnly] =
    useState<boolean>(false);
  const [waveFilter, setWaveFilter] = useState<number | 'all'>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string>(() => {
    return (
      graphData.criticalPathTaskIds[1] ||
      graphData.nodes[0]?.id ||
      'task-software-architect'
    );
  });
  const [activeReplayStep, setActiveReplayStep] = useState<number | null>(null);
  const [reheatIteration, setReheatIteration] = useState<number>(0);
  const [dragPositions, setDragPositions] = useState<
    Record<string, { x: number; y: number }>
  >({});
  const [zoomTransform, setZoomTransform] = useState<d3.ZoomTransform>(
    d3.zoomIdentity
  );

  const svgRef = useRef<SVGSVGElement | null>(null);
  const zoomBehaviorRef = useRef<d3.ZoomBehavior<
    SVGSVGElement,
    unknown
  > | null>(null);

  const baseLayout = useMemo(
    () => computeSettledForceLayout(graphData, layoutMode, reheatIteration),
    [graphData, layoutMode, reheatIteration]
  );

  const renderedNodes = useMemo<SimNode[]>(() => {
    return baseLayout.nodes.map((node) => {
      const override = dragPositions[node.id];
      if (!override) return node;
      return {
        ...node,
        x: override.x,
        y: override.y,
      };
    });
  }, [baseLayout.nodes, dragPositions]);

  const renderedLinks = useMemo<PositionedEdge[]>(() => {
    const nodeMap = new Map(renderedNodes.map((n) => [n.id, n]));
    const edges: PositionedEdge[] = [];
    for (const link of graphData.links) {
      const sourceNode = nodeMap.get(link.sourceId);
      const targetNode = nodeMap.get(link.targetId);
      if (!sourceNode || !targetNode) continue;
      edges.push({
        ...link,
        sourceNode,
        targetNode,
      });
    }
    return edges;
  }, [graphData.links, renderedNodes]);

  // Ensure selectedTaskId always points to a valid node when tasks change
  const effectiveSelectedTaskId = useMemo(() => {
    if (graphData.nodes.some((n) => n.id === selectedTaskId)) {
      return selectedTaskId;
    }
    return graphData.nodes[0]?.id ?? '';
  }, [graphData.nodes, selectedTaskId]);

  // Step through execution flow animation when activeReplayStep is active
  useEffect(() => {
    if (activeReplayStep === null) return;
    if (activeReplayStep > graphData.nodes.length) {
      const stopTimer = setTimeout(() => {
        setActiveReplayStep(null);
      }, 600);
      return () => clearTimeout(stopTimer);
    }
    const timer = setTimeout(() => {
      const nextStep = activeReplayStep + 1;
      const nextNode = graphData.nodes[nextStep - 1];
      if (nextNode) {
        setSelectedTaskId(nextNode.id);
      }
      setActiveReplayStep(nextStep);
    }, 550);
    return () => clearTimeout(timer);
  }, [activeReplayStep, graphData.nodes]);

  // Attach D3 zoom behavior to the SVG element
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const zoomBehavior = d3
      .zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.55, 2.2])
      .on('zoom', (event: d3.D3ZoomEvent<SVGSVGElement, unknown>) => {
        setZoomTransform(event.transform);
      });

    zoomBehaviorRef.current = zoomBehavior;
    const selection = d3.select(svgEl);
    selection.call(zoomBehavior);
    selection.on('dblclick.zoom', null);

    return () => {
      selection.on('.zoom', null);
    };
  }, []);

  // Attach D3 drag behavior to node groups
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const nodeElements = d3
      .select(svgEl)
      .selectAll<SVGGElement, unknown>('g[data-dag-node-id]');

    const dragBehavior = d3
      .drag<SVGGElement, unknown>()
      .on('drag', (event) => {
        const targetEl = event.sourceEvent.currentTarget as SVGGElement | null;
        const nodeId = targetEl?.getAttribute('data-dag-node-id');
        if (!nodeId) return;
        const nextX = clampX(event.x);
        const nextY = clampY(event.y);
        setDragPositions((prev) => ({
          ...prev,
          [nodeId]: { x: nextX, y: nextY },
        }));
      });

    nodeElements.call(dragBehavior);
  }, [renderedNodes.length, layoutMode]);

  const handleZoomBy = (factor: number) => {
    const svgEl = svgRef.current;
    const zoomBehavior = zoomBehaviorRef.current;
    if (!svgEl || !zoomBehavior) return;
    d3.select(svgEl)
      .transition()
      .duration(160)
      .call(zoomBehavior.scaleBy, factor);
  };

  const handleResetView = () => {
    const svgEl = svgRef.current;
    const zoomBehavior = zoomBehaviorRef.current;
    if (!svgEl || !zoomBehavior) return;
    d3.select(svgEl)
      .transition()
      .duration(180)
      .call(zoomBehavior.transform, d3.zoomIdentity);
  };

  const handleReheatPhysics = () => {
    setDragPositions({});
    setReheatIteration((prev) => prev + 1);
  };

  const handleSwitchLayoutMode = (mode: 'wave-guided' | 'free-force') => {
    setDragPositions({});
    setLayoutMode(mode);
  };

  const handleStartFlowReplay = () => {
    const firstNode = graphData.nodes[0];
    if (firstNode) {
      setSelectedTaskId(firstNode.id);
    }
    setActiveReplayStep(1);
  };

  const selectedNode = useMemo(() => {
    return (
      graphData.nodes.find((n) => n.id === effectiveSelectedTaskId) ??
      graphData.nodes[0] ??
      null
    );
  }, [graphData.nodes, effectiveSelectedTaskId]);

  const connectedTaskSet = useMemo(() => {
    const set = new Set<string>();
    if (!selectedNode) return set;
    set.add(selectedNode.id);
    for (const dep of selectedNode.dependencies) set.add(dep);
    for (const child of selectedNode.dependents) set.add(child);
    return set;
  }, [selectedNode]);

  return (
    <div className="space-y-4" data-testid="dag-force-container">
      {/* Top Control & Telemetry Strip */}
      <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3 bg-white border border-slate-200 rounded-lg p-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-800">
            <span className="font-semibold text-slate-950">
              D3 Force-Directed Task Dependency Graph
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {graphData.nodes.length} nodes
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {graphData.links.length} directed edges
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-blue-800 font-medium">
              Critical Path:{' '}
              {graphData.criticalPathDurationMs > 0
                ? `${(graphData.criticalPathDurationMs / 1000).toFixed(1)}s`
                : 'not measured'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-emerald-800 font-medium">
              Parallel Speedup:{' '}
              {graphData.parallelismFactor > 0
                ? `${graphData.parallelismFactor}x`
                : 'not measured'}
            </span>
          </div>
          <p className="text-xs text-slate-700">
            Drag nodes to adjust force positions, click any agent node to
            inspect upstream prerequisites and downstream execution flow, or
            step through topological wave propagation.
          </p>
        </div>

        {/* Interactive Graph Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Layout Mode Segmented Toggle */}
          <div className="flex items-center gap-1 p-1 bg-slate-200/80 rounded-lg">
            <button
              type="button"
              onClick={() => handleSwitchLayoutMode('wave-guided')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                layoutMode === 'wave-guided'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-900 hover:text-black'
              }`}
            >
              Wave-Guided Force
            </button>
            <button
              type="button"
              onClick={() => handleSwitchLayoutMode('free-force')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                layoutMode === 'free-force'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-900 hover:text-black'
              }`}
            >
              Free Force Topology
            </button>
          </div>

          <button
            type="button"
            onClick={() => setHighlightCriticalOnly((prev) => !prev)}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
              highlightCriticalOnly
                ? 'bg-amber-600 text-white border-amber-600'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
            }`}
          >
            {highlightCriticalOnly
              ? 'Showing Critical Path'
              : 'Highlight Critical Path'}
          </button>

          <button
            type="button"
            onClick={handleStartFlowReplay}
            disabled={activeReplayStep !== null}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-ink-2 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {activeReplayStep !== null
              ? `Flow Step ${Math.min(activeReplayStep, graphData.nodes.length)}/${graphData.nodes.length}`
              : 'Simulate Execution Flow'}
          </button>
        </div>
      </div>

      {/* Wave Filter Bar & Zoom Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200 rounded-lg">
          <button
            type="button"
            onClick={() => setWaveFilter('all')}
            className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              waveFilter === 'all'
                ? 'bg-white text-[#0b1220] shadow-xs'
                : 'bg-white border border-slate-400 text-[#0b1220] hover:bg-slate-100'
            }`}
          >
            All 5 Waves ({graphData.nodes.length})
          </button>
          {[1, 2, 3, 4, 5].map((w) => {
            const count = graphData.nodes.filter((n) => n.wave === w).length;
            return (
              <button
                key={w}
                type="button"
                onClick={() => setWaveFilter(w)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  waveFilter === w
                    ? 'bg-white text-[#0b1220] shadow-xs'
                    : 'bg-white border border-slate-400 text-[#0b1220] hover:bg-slate-100'
                }`}
              >
                {WAVE_TITLES[w]} ({count})
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleZoomBy(1.2)}
            aria-label="Zoom in DAG canvas"
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <ZoomIn className="w-3.5 h-3.5" />
            Zoom In
          </button>
          <button
            type="button"
            onClick={() => handleZoomBy(0.84)}
            aria-label="Zoom out DAG canvas"
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <ZoomOut className="w-3.5 h-3.5" />
            Zoom Out
          </button>
          <button
            type="button"
            onClick={handleResetView}
            aria-label="Reset DAG zoom view"
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            Reset View
          </button>
          <button
            type="button"
            onClick={handleReheatPhysics}
            aria-label="Re-run D3 force simulation"
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Re-Solve Forces
          </button>
        </div>
      </div>

      {/* Main Split: D3 Force-Directed SVG Canvas (Left) + Selected Node Execution Inspector (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        {/* Left 8 Columns: D3 Force-Directed SVG Canvas */}
        <div className="lg:col-span-8 border border-line rounded-lg bg-white overflow-hidden flex flex-col justify-between">
          <div className="px-4 py-2.5 border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs text-text">
            <div className="flex items-center gap-2 font-mono">
              <GitBranch className="w-3.5 h-3.5 text-accent" />
              <span>
                DAG Force Simulation ·{' '}
                {layoutMode === 'wave-guided'
                  ? 'Wave-Stratified X Force + Link/Charge Equilibrium'
                  : 'Unconstrained Force-Directed Equilibrium'}
              </span>
            </div>
            <div className="flex items-center gap-3 text-muted font-mono tabular-nums">
              <span>Zoom: {Math.round(zoomTransform.k * 100)}%</span>
              <span aria-hidden="true">·</span>
              <span>
                {isRunningBuild || activeReplayStep !== null
                  ? 'Execution Flow Active'
                  : 'Equilibrium Settled'}
              </span>
            </div>
          </div>

          <div className="relative w-full overflow-hidden">
            <svg
              ref={svgRef}
              data-testid="d3-dag-force-svg"
              viewBox={`0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}`}
              className="w-full h-[460px] select-none cursor-grab active:cursor-grabbing"
              role="img"
              aria-label="D3 Force-Directed Agent Task Dependency Graph"
            >
              <rect width={CANVAS_WIDTH} height={CANVAS_HEIGHT} fill="#ffffff" />
              <defs>
                {/* Subtle Engineering Grid Pattern */}
                <pattern
                  id="dag-grid-pattern"
                  width="32"
                  height="32"
                  patternUnits="userSpaceOnUse"
                >
                  <path
                    d="M 32 0 L 0 0 0 32"
                    fill="none"
                    stroke="rgba(15, 23, 42, 0.06)"
                    strokeWidth="1"
                  />
                </pattern>

                {/* Arrowhead Markers for Directed Edges */}
                <marker
                  id="dag-arrow-default"
                  viewBox="0 -5 10 10"
                  refX="10"
                  refY="0"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M0,-4L10,0L0,4" fill="#475569" />
                </marker>
                <marker
                  id="dag-arrow-active"
                  viewBox="0 -5 10 10"
                  refX="10"
                  refY="0"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto"
                >
                  <path d="M0,-4L10,0L0,4" fill="#38bdf8" />
                </marker>
                <marker
                  id="dag-arrow-critical"
                  viewBox="0 -5 10 10"
                  refX="10"
                  refY="0"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto"
                >
                  <path d="M0,-4L10,0L0,4" fill="#f59e0b" />
                </marker>
              </defs>

              {/* Background Grid */}
              <rect
                width={CANVAS_WIDTH}
                height={CANVAS_HEIGHT}
                fill="url(#dag-grid-pattern)"
              />

              <g
                transform={`translate(${zoomTransform.x},${zoomTransform.y}) scale(${zoomTransform.k})`}
              >
                {/* Wave Column Guides when in wave-guided mode */}
                {layoutMode === 'wave-guided' &&
                  [1, 2, 3, 4, 5].map((w) => {
                    const colX = getWaveTargetX(w);
                    const isWaveSelected =
                      waveFilter === 'all' || waveFilter === w;
                    return (
                      <g
                        key={`wave-col-${w}`}
                        opacity={isWaveSelected ? 1 : 0.25}
                      >
                        <line
                          x1={colX}
                          y1={28}
                          x2={colX}
                          y2={CANVAS_HEIGHT - 20}
                          stroke="rgba(15, 23, 42, 0.14)"
                          strokeDasharray="4 4"
                          strokeWidth="1"
                        />
                        <text
                          x={colX}
                          y={20}
                          textAnchor="middle"
                          fill="#475569"
                          fontSize="10"
                          fontFamily="monospace"
                          fontWeight="600"
                        >
                          {WAVE_TITLES[w]}
                        </text>
                      </g>
                    );
                  })}

                {/* Directed Dependency Edges */}
                {renderedLinks.map((link) => {
                  const src = link.sourceNode;
                  const tgt = link.targetNode;

                  const isTouchingSelected =
                    selectedNode &&
                    (src.id === selectedNode.id || tgt.id === selectedNode.id);
                  const isWaveMatch =
                    waveFilter === 'all' ||
                    src.wave === waveFilter ||
                    tgt.wave === waveFilter;

                  const shouldHighlightCritical =
                    link.isCriticalEdge &&
                    (highlightCriticalOnly || !selectedNode);

                  // Shorten endpoints so arrowhead lands cleanly on node boundary
                  const dx = tgt.x - src.x;
                  const dy = tgt.y - src.y;
                  const dist = Math.max(1, Math.hypot(dx, dy));
                  const sourcePad = 36;
                  const targetPad = 42;
                  const startX = src.x + (dx / dist) * sourcePad;
                  const startY = src.y + (dy / dist) * (sourcePad * 0.65);
                  const endX = tgt.x - (dx / dist) * targetPad;
                  const endY = tgt.y - (dy / dist) * (targetPad * 0.65);
                  const midX = (startX + endX) / 2;

                  const pathData = `M ${startX} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`;

                  const strokeColor = shouldHighlightCritical
                    ? '#f59e0b'
                    : isTouchingSelected
                      ? '#38bdf8'
                      : '#475569';

                  const markerId = shouldHighlightCritical
                    ? 'url(#dag-arrow-critical)'
                    : isTouchingSelected
                      ? 'url(#dag-arrow-active)'
                      : 'url(#dag-arrow-default)';

                  const edgeOpacity = !isWaveMatch
                    ? 0.14
                    : highlightCriticalOnly
                      ? link.isCriticalEdge
                        ? 0.96
                        : 0.16
                      : isTouchingSelected
                        ? 0.95
                        : 0.55;

                  return (
                    <g key={link.id} opacity={edgeOpacity}>
                      <path
                        d={pathData}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={
                          shouldHighlightCritical || isTouchingSelected ? 2.2 : 1.3
                        }
                        markerEnd={markerId}
                      />
                      {(isTouchingSelected ||
                        link.isCriticalEdge ||
                        isRunningBuild ||
                        activeReplayStep !== null) && (
                        <circle
                          r={shouldHighlightCritical ? 3.2 : 2.5}
                          fill={shouldHighlightCritical ? '#fbbf24' : '#38bdf8'}
                        >
                          <animateMotion
                            dur={link.isCriticalEdge ? '1.8s' : '2.4s'}
                            repeatCount="indefinite"
                            path={pathData}
                          />
                        </circle>
                      )}
                    </g>
                  );
                })}

                {/* Force-Directed Task Nodes */}
                {renderedNodes.map((node) => {
                  const isSelected = selectedNode?.id === node.id;
                  const isNeighbor = connectedTaskSet.has(node.id);
                  const isWaveMatch =
                    waveFilter === 'all' || node.wave === waveFilter;
                  const isReplayingReached =
                    activeReplayStep === null ||
                    node.executionOrder <= activeReplayStep;

                  const nodeOpacity = !isWaveMatch
                    ? 0.22
                    : highlightCriticalOnly && !node.isOnCriticalPath
                      ? 0.28
                      : !isReplayingReached
                        ? 0.35
                        : 1;

                  const borderColor = isSelected
                    ? '#0284c7'
                    : node.isOnCriticalPath
                      ? '#b45309'
                      : isNeighbor
                        ? '#64748b'
                        : '#cbd5e1';

                  const badgeBg =
                    node.wave === 1
                      ? '#dbeafe'
                      : node.wave === 2
                        ? '#e0e7ff'
                        : node.wave === 3
                          ? '#d1fae5'
                          : node.wave === 4
                            ? '#fef3c7'
                            : '#e2e8f0';

                  const shortLabel =
                    node.agentName.length > 17
                      ? `${node.agentName.slice(0, 16)}…`
                      : node.agentName;

                  return (
                    <g
                      key={node.id}
                      data-dag-node-id={node.id}
                      transform={`translate(${node.x},${node.y})`}
                      opacity={nodeOpacity}
                      onClick={() => setSelectedTaskId(node.id)}
                      className="cursor-pointer"
                    >
                      {/* Outer Selection or Critical Halo */}
                      {(isSelected || node.isOnCriticalPath) && (
                        <rect
                          x={-66}
                          y={-27}
                          width={132}
                          height={54}
                          rx={10}
                          fill="none"
                          stroke={isSelected ? '#38bdf8' : '#f59e0b'}
                          strokeWidth={isSelected ? 2 : 1.2}
                          strokeDasharray={isSelected ? undefined : '3 2'}
                          opacity={isSelected ? 0.9 : 0.65}
                        />
                      )}

                      {/* Node Card Body */}
                      <rect
                        x={-62}
                        y={-23}
                        width={124}
                        height={46}
                        rx={8}
                        fill={isSelected ? '#eef6ff' : '#ffffff'}
                        stroke={borderColor}
                        strokeWidth={isSelected ? 2 : 1.2}
                      />

                      {/* Top Row: Step & Wave Index + Duration */}
                      <rect
                        x={-56}
                        y={-18}
                        width={42}
                        height={14}
                        rx={3}
                        fill={badgeBg}
                      />
                      <text
                        x={-35}
                        y={-8}
                        textAnchor="middle"
                        fill="#0f172a"
                        fontSize="8.5"
                        fontFamily="monospace"
                        fontWeight="600"
                      >
                        #{node.executionOrder}·W{node.wave}
                      </text>

                      <text
                        x={54}
                        y={-8}
                        textAnchor="end"
                        fill={node.isOnCriticalPath ? '#b45309' : '#475569'}
                        fontSize="8.5"
                        fontFamily="monospace"
                        fontWeight="600"
                      >
                        {node.durationMs > 0
                          ? `${(node.durationMs / 1000).toFixed(1)}s`
                          : 'not measured'}
                      </text>

                      {/* Bottom Row: Agent Name */}
                      <text
                        x={0}
                        y={12}
                        textAnchor="middle"
                        fill="#0f172a"
                        fontSize="10"
                        fontWeight="600"
                      >
                        {shortLabel}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>

          {/* Accessible Quick-Select Node Strip (Syncs with D3 Canvas & Playwright Accessibility Tree) */}
          <div className="px-4 py-2.5 bg-surface-2 border-t border-line flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-mono text-muted shrink-0 mr-1">
              Jump to Node:
            </span>
            {graphData.nodes.map((node) => {
              const isSelected = selectedNode?.id === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => setSelectedTaskId(node.id)}
                  className={`px-2.5 py-1 rounded text-xs font-mono transition-colors whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-accent text-white font-semibold'
                      : node.isOnCriticalPath
                        ? 'bg-surface text-amber-800 border border-amber-400 hover:bg-amber-50'
                        : 'bg-surface text-text border border-line hover:bg-surface-2'
                  }`}
                >
                  #{node.executionOrder} {node.agentName} (W{node.wave})
                </button>
              );
            })}
          </div>
        </div>

        {/* Right 4 Columns: Selected Node & Dependency Chain Inspector */}
        <div className="lg:col-span-4 border border-slate-200 rounded-lg bg-slate-50/70 p-4 flex flex-col justify-between space-y-4">
          {selectedNode ? (
            <div className="space-y-4">
              <div className="border-b border-slate-200 pb-3">
                <div className="flex items-center justify-between text-xs text-slate-500 font-mono">
                  <span>
                    Step #{selectedNode.executionOrder} · Wave{' '}
                    {selectedNode.wave}
                  </span>
                  <span
                    className={
                      selectedNode.isOnCriticalPath
                        ? 'text-amber-700 font-semibold'
                        : 'text-slate-600'
                    }
                  >
                    {selectedNode.isOnCriticalPath
                      ? 'Critical Path Node'
                      : 'Parallel Branch Node'}
                  </span>
                </div>
                <h3 className="text-base font-bold text-slate-900 mt-1">
                  {selectedNode.agentName}
                </h3>
                <p className="text-xs font-medium text-slate-700 mt-0.5">
                  {selectedNode.title}
                </p>
              </div>

              {/* Derived DAG schedule & Model Metrics */}
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="bg-white border border-slate-200 rounded-md p-2.5">
                  <div className="text-slate-500">Task Duration</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                    {selectedNode.durationMs > 0
                      ? `${(selectedNode.durationMs / 1000).toFixed(1)}s`
                      : 'not measured'}{' '}
                    ({selectedNode.status})
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-md p-2.5">
                  <div className="text-slate-500">DAG schedule (derived)</div>
                  <div className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                    {selectedNode.durationMs > 0 || selectedNode.earliestFinishMs > 0
                      ? `${(selectedNode.earliestStartMs / 1000).toFixed(1)}s → ${(selectedNode.earliestFinishMs / 1000).toFixed(1)}s`
                      : 'not measured'}
                  </div>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-md p-3 text-xs space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Assigned Model:</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {selectedNode.assignedModel}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Target Files:</span>
                  <span className="font-mono text-slate-700 truncate max-w-[190px]">
                    {selectedNode.targetFiles.join(', ')}
                  </span>
                </div>
                <p className="text-slate-600 pt-1 border-t border-slate-100">
                  {selectedNode.outputSummary}
                </p>
              </div>

              {/* Upstream Prerequisites (Incoming Directed Edges) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800">
                    Upstream Prerequisites ({selectedNode.inDegree})
                  </span>
                  <span className="font-mono text-slate-500">Must finish first</span>
                </div>
                {selectedNode.dependencies.length === 0 ? (
                  <div className="text-xs text-slate-500 bg-white border border-slate-200 rounded-md p-2.5">
                    Root Wave 1 Entry Task (No upstream prerequisites)
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedNode.dependencies.map((depId) => {
                      const depNode = graphData.nodes.find(
                        (n) => n.id === depId
                      );
                      if (!depNode) return null;
                      return (
                        <button
                          key={depId}
                          type="button"
                          onClick={() => setSelectedTaskId(depNode.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-800 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0"
                        >
                          <span>
                            W{depNode.wave} · {depNode.agentName}
                          </span>
                          <ArrowRight className="w-3 h-3 text-slate-400" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Downstream Dependents (Outgoing Directed Edges) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800">
                    Downstream Dependents ({selectedNode.outDegree})
                  </span>
                  <span className="font-mono text-slate-500">Unlocks next</span>
                </div>
                {selectedNode.dependents.length === 0 ? (
                  <div className="text-xs text-slate-500 bg-white border border-slate-200 rounded-md p-2.5">
                    Terminal Verification Gate (Final DAG node)
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedNode.dependents.map((childId) => {
                      const childNode = graphData.nodes.find(
                        (n) => n.id === childId
                      );
                      if (!childNode) return null;
                      return (
                        <button
                          key={childId}
                          type="button"
                          onClick={() => setSelectedTaskId(childNode.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-800 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0"
                        >
                          <span>
                            W{childNode.wave} · {childNode.agentName}
                          </span>
                          <ArrowRight className="w-3 h-3 text-blue-600" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {/* Critical Path Sequence Footer */}
          <div className="pt-3 border-t border-slate-200 space-y-2">
            <div className="text-xs font-semibold text-slate-800">
              Critical Path Execution Chain
            </div>
            <div className="flex flex-wrap items-center gap-1 text-xs font-mono text-slate-600">
              {graphData.criticalPathTaskIds.map((critId, idx) => {
                const critNode = graphData.nodes.find((n) => n.id === critId);
                if (!critNode) return null;
                return (
                  <React.Fragment key={critId}>
                    <button
                      type="button"
                      onClick={() => setSelectedTaskId(critNode.id)}
                      className={`hover:underline ${
                        selectedNode?.id === critNode.id
                          ? 'text-blue-700 font-bold'
                          : 'text-slate-700'
                      }`}
                    >
                      {critNode.agentName}
                    </button>
                    {idx < graphData.criticalPathTaskIds.length - 1 && (
                      <span className="text-slate-400">→</span>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
            {onNavigate && (
              <div className="flex items-center justify-between pt-1 text-xs">
                <button
                  type="button"
                  onClick={() => onNavigate('agents')}
                  className="text-blue-700 font-medium hover:underline whitespace-nowrap shrink-0"
                >
                  Open Agent Control Center →
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('files')}
                  className="text-slate-700 font-medium hover:underline whitespace-nowrap shrink-0"
                >
                  View Owned Files →
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
