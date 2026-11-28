(*
 * 乐观锁 CAS 模型（enterprise-hardening.md §2 / INV-8 的 TLA+ 侧）。
 *
 * 场景：两个并发更新（唯一幂等键，都会执行）基于**同一快照版本**（都读到 version=1）
 * 更新同一行。CasGuard=TRUE 时数据库 `where version = $n` 只放行第一个提交，
 * 第二个 → VERSION_CONFLICT（audit failed、零写入）；
 * CasGuard=FALSE 时两次都成功 = **丢失更新**（last-write-wins 的洞，INV8 必须被违反）。
 *
 * 与 scripts/formal/model-check.ts 的场景 5/6 是同一模型的两份机械编码。
 * 语义基准：logic/command.ts 的 PersistStep.update + ifVersion（enterprise-hardening.md §2）。
 *)
------------------------------ MODULE pipeline_version ------------------------------
EXTENDS Naturals

CONSTANT CasGuard
ASSUME CasGuard \in BOOLEAN

Proc == {"a", "b"}

VARIABLES
    \* pc[i]: 进程 i 的程序计数器
    pc,
    \* audit[i]: 终态审计
    audit,
    \* version: 目标行的当前版本（初始 1，每次成功 update +1）
    version,
    \* okCount: 成功的 update 次数（丢失更新时 < 物理写入数…不，丢失更新 = 两次都成功但一次被覆盖，
    \* 所以这里直接数成功次数：CasGuard=TRUE 时至多 1，FALSE 时 = 2 且 version 只前进 1——洞的形态）
    okCount

TypeOK ==
    /\ pc \in [Proc -> {"idle", "commit", "done"}]
    /\ audit \in [Proc -> {"", "ok", "failed"}]
    /\ version \in Nat
    /\ okCount \in Nat
    /\ version >= 1
    /\ okCount <= 2

Init ==
    /\ pc = [p \in Proc |-> "idle"]
    /\ audit = [p \in Proc |-> ""]
    /\ version = 1
    /\ okCount = 0

(* 每个进程都基于同一快照 version=1 发起 CAS 更新（并发竞争的前提） *)
Snapshot == 1

Invoke(p) ==
    /\ pc[p] = "idle"
    /\ pc' = [pc EXCEPT ![p] = "commit"]
    /\ UNCHANGED <<audit, version, okCount>>

Commit(p) ==
    /\ pc[p] = "commit"
    /\ IF CasGuard /\ version # Snapshot
           THEN (* 数据库 where version = $n 落空 → VERSION_CONFLICT：回滚、审计 failed、零写入 *)
                /\ audit' = [audit EXCEPT ![p] = "failed"]
                /\ pc' = [pc EXCEPT ![p] = "done"]
                /\ UNCHANGED <<version, okCount>>
           ELSE (* CAS 通过（或无 CAS）：写入成功，版本前进 *)
                /\ audit' = [audit EXCEPT ![p] = "ok"]
                /\ version' = version + 1
                /\ okCount' = okCount + 1
                /\ pc' = [pc EXCEPT ![p] = "done"]

Next ==
    \/ \E p \in Proc : Invoke(p) \/ Commit(p)

Spec == Init /\ [][Next]_<<pc, audit, version, okCount>>

(* INV-8（enterprise-hardening.md §2）：基于同一快照的两次并发 CAS 更新，至多一次成功；
 * 失败者终态 failed 且零写入。无条件形式——由 cfg 决定在哪个常量组合下检查。 *)
Inv8_AtMostOneSuccess == okCount <= 1

(* CasGuard=TRUE 下的终态形态：恰一次成功（audit 对为 {ok, failed}）且版本恰前进 1 *)
FinalCasGood ==
    (pc["a"] = "done" /\ pc["b"] = "done") =>
        (CasGuard => /\ okCount = 1
                     /\ version = 2
                     /\ (audit["a"] = "ok") = (audit["b"] = "failed"))

=============================================================================
