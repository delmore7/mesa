import type {
  ApprovalConfig,
  CcConfig,
  ExpressionContext,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
} from "./types";
import { evaluateBoolean } from "./expression";

export type DefinitionProblemCode =
  | "MISSING_START"
  | "MULTIPLE_START"
  | "MISSING_END"
  | "DUPLICATE_NODE"
  | "DUPLICATE_EDGE"
  | "UNKNOWN_EDGE_NODE"
  | "DEAD_END"
  | "UNREACHABLE_NODE"
  | "INVALID_REJECT_TARGET"
  | "INVALID_PARALLEL"
  | "INVALID_JOIN"
  | "INCLUSIVE_NO_GUARANTEED_BRANCH"
  | "FORWARD_CYCLE"
  | "INVALID_MESSAGE"
  | "INVALID_SUBPROCESS";

export interface DefinitionProblem {
  code: DefinitionProblemCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export class DefinitionError extends Error {
  constructor(
    readonly code: DefinitionProblemCode,
    message: string,
    readonly nodeId?: string,
  ) {
    super(message);
    this.name = "DefinitionError";
  }
}

export class DefinitionGraph {
  private readonly nodeMap = new Map<string, WorkflowNode>();
  private readonly edgesBySource = new Map<string, WorkflowEdge[]>();
  private readonly startNode: WorkflowNode;

  constructor(readonly definition: WorkflowDefinition) {
    for (const node of definition.nodes) {
      if (this.nodeMap.has(node.id)) {
        throw new DefinitionError("DUPLICATE_NODE", `Duplicate node '${node.id}'`, node.id);
      }
      this.nodeMap.set(node.id, node);
    }
    const starts = definition.nodes.filter((node) => node.type === "start");
    if (starts.length === 0) throw new DefinitionError("MISSING_START", "Definition has no start node");
    if (starts.length > 1) throw new DefinitionError("MULTIPLE_START", "Definition has multiple start nodes");
    this.startNode = starts[0];

    const edgeIds = new Set<string>();
    for (const edge of definition.edges) {
      if (edgeIds.has(edge.id)) {
        throw new DefinitionError("DUPLICATE_EDGE", `Duplicate edge '${edge.id}'`, undefined);
      }
      edgeIds.add(edge.id);
      if (!this.nodeMap.has(edge.source) || !this.nodeMap.has(edge.target)) {
        throw new DefinitionError(
          "UNKNOWN_EDGE_NODE",
          `Edge '${edge.id}' references an unknown node`,
        );
      }
      const list = this.edgesBySource.get(edge.source) ?? [];
      list.push(edge);
      this.edgesBySource.set(edge.source, list);
    }
    if (!definition.nodes.some((node) => node.type === "end")) {
      throw new DefinitionError("MISSING_END", "Definition has no end node");
    }
  }

  get start(): WorkflowNode {
    return this.startNode;
  }

  node(id: string): WorkflowNode | undefined {
    return this.nodeMap.get(id);
  }

  requireNode(id: string): WorkflowNode {
    const node = this.nodeMap.get(id);
    if (!node) throw new DefinitionError("UNKNOWN_EDGE_NODE", `Unknown node '${id}'`, id);
    return node;
  }

  outgoing(id: string): WorkflowEdge[] {
    return this.edgesBySource.get(id) ?? [];
  }

  next(nodeId: string, context: ExpressionContext = {}, onConditionError?: (edge: WorkflowEdge, error: Error) => void): WorkflowNode {
    const edges = this.outgoing(nodeId);
    if (edges.length === 0) {
      throw new DefinitionError("DEAD_END", `Node '${nodeId}' has no outgoing edge`, nodeId);
    }
    const conditional = edges.filter((edge) => edge.condition);
    const unconditional = edges.filter((edge) => !edge.condition);
    let chosen: WorkflowEdge | undefined;
    for (const edge of conditional) {
      try {
        if (evaluateBoolean(edge.condition!, context)) {
          chosen = edge;
          break;
        }
      } catch (error) {
        // 条件求值失败不再静默：交给调用方记录（实例事件/审计），
        // 行为保持「落到 default 边」不变。
        onConditionError?.(edge, error instanceof Error ? error : new Error(String(error)));
        continue;
      }
    }
    if (!chosen) chosen = unconditional.find((edge) => edge.isDefault) ?? unconditional[0];
    if (!chosen) {
      throw new DefinitionError(
        "DEAD_END",
        `No outgoing edge of '${nodeId}' matched the current context`,
        nodeId,
      );
    }
    return this.requireNode(chosen.target);
  }

  approvalNode(id: string): { node: WorkflowNode; config: ApprovalConfig } | undefined {
    const node = this.nodeMap.get(id);
    if (!node || node.type !== "approval") return undefined;
    return { node, config: node.config as ApprovalConfig };
  }

  ccNode(id: string): { node: WorkflowNode; config: CcConfig } | undefined {
    const node = this.nodeMap.get(id);
    if (!node || node.type !== "cc") return undefined;
    return { node, config: node.config as CcConfig };
  }
}

export function inspectDefinition(definition: WorkflowDefinition): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  try {
    const graph = new DefinitionGraph(definition);
    const reachable = new Set<string>();
    const queue = [graph.start.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const edge of graph.outgoing(id)) queue.push(edge.target);
    }
    // 前向环检测：审批流的回退只能走 rejectTargets（运行时按 attempt 计数），
    // 出边构成的前向环会让推进过程无限循环，必须设计期拦截。
    const cyclic = findForwardCycles(graph, graph.start.id);
    for (const nodeId of cyclic) {
      problems.push({
        code: "FORWARD_CYCLE",
        message: `Node '${nodeId}' participates in a forward cycle; use rejectTargets for returns instead`,
        nodeId,
      });
    }
    for (const node of definition.nodes) {
      if (!reachable.has(node.id)) {
        problems.push({
          code: "UNREACHABLE_NODE",
          message: `Node '${node.id}' is not reachable from start`,
          nodeId: node.id,
        });
      }
      if (node.type === "parallel") {
        const outgoing = graph.outgoing(node.id);
        if (outgoing.length < 2) {
          problems.push({
            code: "INVALID_PARALLEL",
            message: `Parallel node '${node.id}' needs at least two outgoing edges`,
            nodeId: node.id,
          });
        }
        const joins = outgoing.map((edge) => findJoin(graph, edge.target));
        const joinIds = new Set(joins.filter((id): id is string => Boolean(id)));
        if (joins.some((id) => !id) || joinIds.size !== 1) {
          problems.push({
            code: "INVALID_PARALLEL",
            message: `Parallel node '${node.id}' must converge on exactly one join`,
            nodeId: node.id,
          });
        }
        // 包容分支语义：出边条件运行时求值，仅激活为真的分支。若所有出边都
        // 带条件且无 default 出边，可能零激活（运行时 INCLUSIVE_NO_ACTIVE_BRANCH），
        // 设计期给出警告提示补 default 出边。
        const hasUnconditional = outgoing.some((edge) => !edge.condition);
        if (!hasUnconditional && outgoing.length > 0) {
          problems.push({
            code: "INCLUSIVE_NO_GUARANTEED_BRANCH",
            message: `Parallel node '${node.id}' has only conditional outgoing edges without a default edge; add an unconditional (default) branch to guarantee at least one active branch`,
            nodeId: node.id,
          });
        }
      }
      if (node.type === "join") {
        const incoming = definition.edges.filter((edge) => edge.target === node.id);
        if (incoming.length < 2) {
          problems.push({
            code: "INVALID_JOIN",
            message: `Join node '${node.id}' needs at least two incoming edges`,
            nodeId: node.id,
          });
        }
      }
      if (node.type === "message") {
        const message = (node.config as { message?: unknown } | undefined)?.message;
        if (typeof message !== "string" || message.trim() === "") {
          problems.push({
            code: "INVALID_MESSAGE",
            message: `Message node '${node.id}' needs a message name`,
            nodeId: node.id,
          });
        }
      }
      if (node.type === "subprocess") {
        const config = (node.config ?? {}) as { definitionKey?: unknown };
        if (typeof config.definitionKey !== "string" || config.definitionKey.trim() === "") {
          problems.push({
            code: "INVALID_SUBPROCESS",
            message: `Subprocess node '${node.id}' needs a child definitionKey`,
            nodeId: node.id,
          });
        }
      }
      if (node.type === "approval") {
        const config = node.config as ApprovalConfig;
        for (const target of config.rejectTargets ?? []) {
          if (target === "start") continue;
          const targetNode = graph.node(target);
          if (!targetNode || targetNode.type !== "approval") {
            problems.push({
              code: "INVALID_REJECT_TARGET",
              message: `Reject target '${target}' of node '${node.id}' is not an approval node`,
              nodeId: node.id,
            });
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof DefinitionError) {
      problems.push({ code: error.code, message: error.message, nodeId: error.nodeId });
    } else {
      problems.push({ code: "DEAD_END", message: (error as Error).message });
    }
  }
  return problems;
}


/**
 * 找出参与「前向环」的节点：从 start 出发做 DFS，凡回边（指向当前 DFS 栈内
 * 节点的边）的两端节点都被视为环成员。返回去重后的节点 id 集合。
 */
function findForwardCycles(graph: DefinitionGraph, startId: string): Set<string> {
  const cyclic = new Set<string>();
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited 1=in-stack 2=done
  const stack: string[] = [];
  const visit = (id: string): void => {
    const current = state.get(id) ?? 0;
    if (current === 1) {
      // 回边：栈内从该节点到当前节点都算环成员
      const from = stack.indexOf(id);
      if (from >= 0) for (const nodeId of stack.slice(from)) cyclic.add(nodeId);
      cyclic.add(id);
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    stack.push(id);
    for (const edge of graph.outgoing(id)) visit(edge.target);
    stack.pop();
    state.set(id, 2);
  };
  visit(startId);
  return cyclic;
}

function findJoin(graph: DefinitionGraph, startId: string): string | null {
  return findJoinAfter(graph, startId, 0);
}

function findJoinAfter(
  graph: DefinitionGraph,
  startId: string,
  depth: number,
): string | null {
  if (depth > 16) return null;
  const queue = [startId];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = graph.requireNode(id);
    if (node.type === "join") return id;
    if (node.type === "parallel") {
      const targets = graph.outgoing(id).map((edge) => edge.target);
      const joins = targets.map((target) => findJoinAfter(graph, target, depth + 1));
      const ids = new Set(joins.filter((value): value is string => Boolean(value)));
      if (ids.size !== 1 || joins.some((value) => !value)) return null;
      for (const edge of graph.outgoing(joins[0]!)) queue.push(edge.target);
      continue;
    }
    for (const edge of graph.outgoing(id)) queue.push(edge.target);
  }
  return null;
}
