/**
 * 流程画布图操作（零依赖，纯函数）——交互借鉴 oct-edge-functions 的
 * web/src/designer/graphOps.ts（边插入 / 条件拆分 / 并行拆分 / 加分支 / 折叠），
 * 但落到 Mesa 原生定义模型：
 *   - 节点：{ id, type, name, config }
 *   - 边：{ id, source, target, condition?, isDefault? }（条件边自带 MBEL 表达式）
 *   - 并行用原生 parallel/join 节点；条件分支用"条件边 + default 边"隐式 XOR（无需节点）
 */

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36).slice(-4)}${seq}`;
}

export function genId(nodes, base) {
  let id = base;
  let index = 0;
  while (nodes.some((node) => node.id === id)) {
    index += 1;
    id = `${base}-${index}`;
  }
  return id;
}

let edgeSeq = 0;
/** 全局递增的边 id（调用点的数组长度不可靠，不能用来保证唯一） */
export function edgeId() {
  edgeSeq += 1;
  return `e-${Date.now().toString(36).slice(-4)}${edgeSeq}`;
}

const NODE_TEMPLATES = {
  approval: () => ({ type: "approval", name: "审批", config: { assignees: [{ source: "user", value: "u-approver" }], mode: "any" } }),
  message: () => ({ type: "message", name: "等待消息" }),
  timer: () => ({ type: "timer", name: "定时等待", config: { hours: 1 } }),
  integration: () => ({ type: "integration", name: "集成调用", config: { integration: "erp.sync", maxAttempts: 1 } }),
  decision: () => ({ type: "decision", name: "决策", config: { decisionTable: "" } }),
  end: () => ({ type: "end", name: "结束" }),
};

function cloneNode(node, id) {
  return JSON.parse(JSON.stringify({ ...node, id }));
}

/** 在 A→B 边上插入一个节点：A→X→B（条件边留在 A→X） */
export function insertInline(def, edgeIndex, type) {
  const edge = def.edges[edgeIndex];
  if (!edge) return { nodes: def.nodes, edges: def.edges, focus: null };
  const template = (NODE_TEMPLATES[type] ?? NODE_TEMPLATES.approval)();
  const node = { id: genId(def.nodes, template.type === "approval" ? "approve" : template.type), ...template };
  const nodes = [...def.nodes, node];
  const edges = def.edges.filter((_, index) => index !== edgeIndex);
  edges.push({
    id: edgeId(edges, "e"),
    source: edge.source,
    target: node.id,
    ...(edge.condition ? { condition: edge.condition } : {}),
    ...(edge.isDefault ? { isDefault: true } : {}),
  });
  edges.push({ id: edgeId(edges, "e"), source: node.id, target: edge.target });
  return { nodes, edges, focus: node.id };
}

/** 条件分支（隐式 XOR）：A→B 拆成 A→B(条件) + A→B(default)，无需分支节点 */
export function insertExclusive(def, edgeIndex, conditionSource) {
  const edge = def.edges[edgeIndex];
  if (!edge) return { nodes: def.nodes, edges: def.edges, focus: null, edgeId: null };
  const conditional = {
    id: edgeId(def.edges, "e"),
    source: edge.source,
    target: edge.target,
    condition: { schemaVersion: "1.0", source: conditionSource || "form.amount >= 1000" },
  };
  const fallback = { id: edgeId([...def.edges, conditional], "e"), source: edge.source, target: edge.target, isDefault: true };
  const edges = [...def.edges.filter((_, index) => index !== edgeIndex), conditional, fallback];
  return { nodes: def.nodes, edges, focus: null, edgeId: conditional.id };
}

/**
 * 并行分支：A→B 拆成 A→parallel→[B, B']→join→B 的下游。
 * 若 B 是终点（无出边），两支直接汇到 B（共享终点，无需 join）。
 */
export function insertParallel(def, edgeIndex) {
  const edge = def.edges[edgeIndex];
  if (!edge) return { nodes: def.nodes, edges: def.edges, focus: null };
  const tail = def.nodes.find((node) => node.id === edge.target);
  if (!tail) return { nodes: def.nodes, edges: def.edges, focus: null };
  const parallel = { id: genId(def.nodes, "parallel"), type: "parallel", name: "并行分支" };
  const nodes = [...def.nodes, parallel];
  const edges = def.edges.filter((_, index) => index !== edgeIndex).concat([
    { id: edgeId(def.edges, "e"), source: edge.source, target: parallel.id, ...(edge.condition ? { condition: edge.condition } : {}) },
  ]);
  const tailOut = def.edges.filter((item) => item.source === tail.id);
  if (tailOut.length === 0) {
    edges.push({ id: edgeId(edges, "e"), source: parallel.id, target: tail.id });
    edges.push({ id: edgeId(edges, "e"), source: parallel.id, target: tail.id });
    return { nodes, edges, focus: parallel.id };
  }
  const clone = cloneNode(tail, genId(nodes, tail.type));
  nodes.push(clone);
  const join = { id: genId(nodes, "join"), type: "join", name: "汇合", config: { joinMode: "all" } };
  nodes.push(join);
  edges.push({ id: edgeId(edges, "e"), source: parallel.id, target: tail.id });
  edges.push({ id: edgeId(edges, "e"), source: parallel.id, target: clone.id });
  for (const out of tailOut) {
    edges.push({ id: edgeId(edges, "e"), source: clone.id, target: out.target, ...(out.condition ? { condition: out.condition } : {}) });
  }
  const filtered = edges.filter((item) => !(tailOut.some((out) => out.id === item.id)));
  filtered.push({ id: edgeId(edges, "e"), source: tail.id, target: join.id });
  filtered.push({ id: edgeId(edges, "e"), source: clone.id, target: join.id });
  for (const out of tailOut) {
    filtered.push({ id: edgeId(filtered, "e"), source: join.id, target: out.target, ...(out.condition ? { condition: out.condition } : {}), ...(out.isDefault ? { isDefault: true } : {}) });
  }
  return { nodes, edges: filtered, focus: parallel.id };
}

/** 给已有并行加一条分支：克隆该分支的第一个下游节点与 join 前连接 */
export function appendBranch(def, parallelId) {
  const out = def.edges.filter((edge) => edge.source === parallelId);
  if (out.length === 0) return { nodes: def.nodes, edges: def.edges, focus: null };
  const tail = def.nodes.find((node) => node.id === out[0].target);
  if (!tail) return { nodes: def.nodes, edges: def.edges, focus: null };
  const join = def.nodes.find((node) => {
    if (node.type !== "join") return false;
    const inbound = def.edges.filter((edge) => edge.target === node.id);
    return inbound.length >= 2 && def.nodes.some((item) => item.id === out[0].target);
  });
  const nodes = [...def.nodes];
  const edges = [...def.edges];
  const clone = cloneNode(tail, genId(nodes, tail.type));
  nodes.push(clone);
  edges.push({ id: edgeId(edges, "e"), source: parallelId, target: clone.id });
  if (join) {
    edges.push({ id: edgeId(edges, "e"), source: clone.id, target: join.id });
    return { nodes, edges, focus: clone.id };
  }
  for (const edge of def.edges.filter((item) => item.source === tail.id)) {
    edges.push({ id: edgeId(edges, "e"), source: clone.id, target: edge.target, ...(edge.condition ? { condition: edge.condition } : {}) });
  }
  return { nodes, edges, focus: clone.id };
}

/** 折叠并行：删掉 parallel/join，前驱直连各分支尾部（join 出边回接） */
export function collapseParallel(def, nodeId) {
  const node = def.nodes.find((item) => item.id === nodeId);
  if (!node || (node.type !== "parallel" && node.type !== "join")) return { nodes: def.nodes, edges: def.edges, focus: null };
  const inEdges = def.edges.filter((edge) => edge.target === nodeId);
  const outEdges = def.edges.filter((edge) => edge.source === nodeId);
  let nodes = def.nodes.filter((item) => item.id !== nodeId);
  let edges = def.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId);
  for (const inEdge of inEdges) {
    for (const outEdge of outEdges) {
      edges.push({
        id: edgeId(edges, "e"),
        source: inEdge.source,
        target: outEdge.target,
        ...(inEdge.condition ? { condition: inEdge.condition } : {}),
        ...(outEdge.condition ? { condition: outEdge.condition } : {}),
      });
    }
  }
  // 孤立 join（≤1 入边）旁路
  for (const joinId of nodes.filter((item) => item.type === "join").map((item) => item.id)) {
    const inbound = edges.filter((edge) => edge.target === joinId);
    if (inbound.length > 1) continue;
    const outbound = edges.filter((edge) => edge.source === joinId);
    nodes = nodes.filter((item) => item.id !== joinId);
    edges = edges.filter((edge) => edge.source !== joinId && edge.target !== joinId);
    for (const inEdge of inbound) {
      for (const outEdge of outbound) {
        edges.push({ id: edgeId(edges, "e"), source: inEdge.source, target: outEdge.target, ...(inEdge.condition ? { condition: inEdge.condition } : {}) });
      }
    }
  }
  return { nodes, edges, focus: null };
}

/** 分层自动布局（Kahn 拓扑 + 层内均分），返回 {id: {x,y}}；不依赖 dagre */
export function layeredLayout(def, options = {}) {
  const nodeW = options.nodeWidth ?? 150;
  const nodeH = options.nodeHeight ?? 64;
  const gapX = options.gapX ?? 60;
  const gapY = options.gapY ?? 90;
  const ids = def.nodes.map((node) => node.id);
  const rank = new Map(ids.map((id) => [id, 0]));
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const edge of def.edges) {
    if (incoming.has(edge.target) && rank.has(edge.source)) incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
  }
  const queue = ids.filter((id) => (incoming.get(id) ?? 0) === 0);
  const seen = new Set();
  while (queue.length > 0) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of def.edges.filter((item) => item.source === id)) {
      rank.set(edge.target, Math.max(rank.get(edge.target) ?? 0, (rank.get(id) ?? 0) + 1));
      incoming.set(edge.target, (incoming.get(edge.target) ?? 1) - 1);
      if ((incoming.get(edge.target) ?? 0) === 0) queue.push(edge.target);
    }
  }
  const byRank = new Map();
  for (const id of ids) {
    const level = rank.get(id) ?? 0;
    byRank.set(level, [...(byRank.get(level) ?? []), id]);
  }
  const layout = {};
  const maxPerRank = Math.max(...[...byRank.values()].map((list) => list.length), 1);
  const canvasW = maxPerRank * (nodeW + gapX);
  for (const [level, list] of byRank) {
    const width = list.length * (nodeW + gapX) - gapX;
    const startX = Math.max(40, (canvasW - width) / 2 + 40);
    list.forEach((id, index) => {
      layout[id] = { x: Math.round(startX + index * (nodeW + gapX)), y: 60 + level * (nodeH + gapY) };
    });
  }
  return layout;
}

export const NODE_INSERT_MENU = [
  { kind: "approval", label: "审批节点" },
  { kind: "exclusive", label: "条件分支" },
  { kind: "parallel", label: "并行分支" },
  { kind: "message", label: "等待消息" },
  { kind: "timer", label: "定时等待" },
  { kind: "integration", label: "集成调用" },
  { kind: "decision", label: "决策表" },
  { kind: "end", label: "结束" },
];
