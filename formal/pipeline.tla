(*
 * 命令管道的 TLA+ 模型（dsl-testing-and-formal.md §3.2 / F1 的 TLC 引擎侧）。
 *
 * 与 scripts/formal/model-check.ts 是**同一个模型的两份机械编码**：
 *   - 本文件供 TLC 穷举（Java + tla2tools.jar 可用时；见 scripts/formal/run-tlc.mjs）；
 *   - model-check.ts 在 Node 里穷举同一状态空间（无 Java 环境的常跑引擎）。
 * 两边检查同一组不变量 INV1..INV7。语义基准：packages/core/src/logic/command.ts
 * （business-logic.md §3.4 的六插槽管道）。
 *
 * 模型参数（pipeline.cfg 给小常数，保证 TLC 秒级穷举）：
 *   Guard      = 数据库唯一约束兜底（TRUE=生产设计；FALSE 用于演示 check-then-set 的洞）
 *   Rejects    = validate 结论为拒绝（INV7 场景）
 *
 * 已知的诚实边界：TLC 与 TS 引擎都只穷举「双进程、同幂等键、固定步骤数」的有穷状态空间；
 * 这是模型检查的意义所在（并发交错是抽样测试测不到的），但不是对任意实现规模的证明。
 *)
------------------------------ MODULE pipeline ------------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Guard, Rejects
ASSUME Guard \in BOOLEAN
ASSUME Rejects \in BOOLEAN

MaxCalls == 2                      (* 单次执行外部调用预算：enrich 读 1 + afterCommit 写 1 *)

(***************************************************************************
 * 进程：两条并发 Invoke（同一命令、同一幂等键——INV2 的交错来源）           *
 ***************************************************************************)
Proc == {"a", "b"}

(***************************
 * 进程局部状态             *
 ***************************)
VARIABLES
    \* pc[i]:   进程 i 的程序计数器
    pc,
    \* audit[i]: 进程 i 的终态审计（"" = 未终态）
    audit,
    \* tx[i]:    进程 i 自己的事务窗口（并发请求各持独立连接/事务）
    tx,
    \* calls[i]: 进程 i 的外部调用步数（预算按**每次执行**计，不跨进程共享）
    calls,

(***************************
 * 共享状态（数据库可见面） *
 ***************************)
    \* rcount: 已提交的可见行数（计数器——同键两次物理插入是两行；集合去重会掩盖 INV2 的洞）
    rcount,
    \* commits: 非重复提交次数（每行恰对应一次提交；集合 ckeys 会把同键重复提交合并而失去对应）
    commits,
    \* ckeys:  已提交的幂等键集合（数据库唯一约束作用在这里）
    ckeys

TypeOK ==
    /\ pc \in [Proc -> {"idle", "idemCheck", "externalRead", "compute",
                         "beginTx", "validate", "decisionGate", "persist",
                         "commit", "afterCommitCall", "done"}]
    /\ audit \in [Proc -> {"", "ok", "rejected", "replay", "failed"}]
    /\ tx \in [Proc -> BOOLEAN]
    /\ calls \in [Proc -> Nat]
    /\ rcount \in Nat
    /\ commits \in Nat
    /\ ckeys \subseteq {"k"}
    /\ rcount <= commits

Init ==
    /\ pc = [p \in Proc |-> "idle"]
    /\ audit = [p \in Proc |-> ""]
    /\ tx = [p \in Proc |-> FALSE]
    /\ calls = [p \in Proc |-> 0]
    /\ rcount = 0
    /\ commits = 0
    /\ ckeys = {}

(***************************************************************************
 * 不变量                                                                  *
 ***************************************************************************)
Inv4_TerminalAudit ==
    \A p \in Proc : audit[p] \in {"", "ok", "rejected", "replay", "failed"}

Inv6_CallBudget == \A p \in Proc : calls[p] <= MaxCalls

(* INV3：每行可见数据都来自一次完整提交（部分写入/缓冲泄漏即违反）；
 * 同键重复提交是两次完整提交——那属于 INV2 的洞，不在这里报 *)
Inv3_NoPartialRows == rcount <= commits

(* INV7：被拒的进程不得留下可见行 *)
Inv7_RejectedNoRows ==
    \A p \in Proc : audit[p] = "rejected" => rcount = 0

(* INV2：至多一行落库（数据库唯一约束把第二次提交转为重放）。
 * 无条件形式——由 cfg 决定在哪个常量组合下检查；写进 Guard => 会在 Guard=FALSE 时恒真（空真）。 *)
Inv2_AtMostOneRow == rcount <= 1

(* INV1 以步骤前置条件体现：ExternalCall 类步骤要求 tx[p] = FALSE *)

(***************************************************************************
 * 动作（与 logic/command.ts 的执行时序一一对应）                           *
 ***************************************************************************)
Invoke(p) ==
    /\ pc[p] = "idle"
    /\ pc' = [pc EXCEPT ![p] = "idemCheck"]
    /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

IdemCheck(p) ==
    /\ pc[p] = "idemCheck"
    (* check-then-set：只检查不占位；占位发生在 Commit——guard=FALSE 时洞在此 *)
    /\ pc' = [pc EXCEPT ![p] = "externalRead"]
    /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

ExternalRead(p) ==
    /\ pc[p] = "externalRead"
    /\ tx[p] = FALSE                          (* INV1：外部数据先取、再开事务 *)
    /\ calls' = [calls EXCEPT ![p] = calls[p] + 1]
    /\ pc' = [pc EXCEPT ![p] = "compute"]
    /\ UNCHANGED <<audit, tx, rcount, commits, ckeys>>

Compute(p) ==
    /\ pc[p] = "compute"
    /\ pc' = [pc EXCEPT ![p] = "beginTx"]
    /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

BeginTx(p) ==
    /\ pc[p] = "beginTx"
    /\ tx' = [tx EXCEPT ![p] = TRUE]
    /\ pc' = [pc EXCEPT ![p] = "validate"]
    /\ UNCHANGED <<audit, calls, rcount, commits, ckeys>>

Validate(p) ==
    /\ pc[p] = "validate"
    /\ pc' = [pc EXCEPT ![p] = "decisionGate"]
    /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

DecisionGate(p) ==
    /\ pc[p] = "decisionGate"
    /\ IF Rejects
           THEN /\ tx' = [tx EXCEPT ![p] = FALSE]   (* rollback *)
                /\ audit' = [audit EXCEPT ![p] = "rejected"]
                /\ pc' = [pc EXCEPT ![p] = "done"]
                /\ UNCHANGED <<calls, rcount, commits, ckeys>>
           ELSE /\ pc' = [pc EXCEPT ![p] = "persist"]
                /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

Persist(p) ==
    /\ pc[p] = "persist"
    /\ pc' = [pc EXCEPT ![p] = "commit"]
    /\ UNCHANGED <<audit, tx, calls, rcount, commits, ckeys>>

Commit(p) ==
    /\ pc[p] = "commit"
    /\ tx[p] = TRUE
    /\ IF Guard /\ ckeys # {}
           THEN (* 数据库唯一约束：第二次提交转为幂等重放，不落库 *)
                /\ audit' = [audit EXCEPT ![p] = "replay"]
                /\ rcount' = rcount
                /\ commits' = commits
                /\ ckeys' = ckeys
           ELSE /\ audit' = [audit EXCEPT ![p] = "ok"]
                /\ rcount' = rcount + 1
                /\ commits' = commits + 1
                /\ ckeys' = ckeys \cup {"k"}
    /\ tx' = [tx EXCEPT ![p] = FALSE]
    /\ pc' = [pc EXCEPT ![p] = "afterCommitCall"]
    /\ UNCHANGED calls

AfterCommitCall(p) ==
    /\ pc[p] = "afterCommitCall"
    /\ tx[p] = FALSE                          (* INV1：写副作用只在提交后 *)
    /\ calls' = [calls EXCEPT ![p] = calls[p] + 1]
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ UNCHANGED <<audit, tx, rcount, commits, ckeys>>

Next ==
    \/ \E p \in Proc :
         \/ Invoke(p) \/ IdemCheck(p) \/ ExternalRead(p) \/ Compute(p) \/ BeginTx(p)
         \/ Validate(p) \/ DecisionGate(p) \/ Persist(p) \/ Commit(p)
         \/ AfterCommitCall(p)

Spec == Init /\ [][Next]_<<pc, audit, tx, calls, rcount, commits, ckeys>>

(* 终态性质：两个进程都 done 时，guard=TRUE 下审计恰为 {ok, replay}、恰一行 *)
FinalGood ==
    (pc["a"] = "done" /\ pc["b"] = "done") =>
        (Guard => /\ rcount = 1
                  /\ (audit["a"] = "ok") = (audit["b"] = "replay"))

=============================================================================
