; 运行 z3 docs/internals/project-event-history.smt2，五个反例查询均应得到 unsat。
; 只建模 project-event-history.ts 的整数索引以及同会话快照的序号选择。
; SDK 交付的序号为严格递增的非负安全整数，可以有空洞。乱序分支走原始全扫描。
(set-logic QF_LIA)
(declare-const n Int)
(declare-const i Int)
(declare-const latest Int)
(declare-const checkpoint Int)
(declare-const seq Int)
(assert (and (<= 0 i) (< i n) (<= 0 checkpoint) (<= 0 seq)))

; 距窗口末尾还有 n-1-i 项时，有 seq + n-1-i <= latest。
; 末项取等号。验证追加任意更大的整数序号后，旧元素仍满足此界。
(define-fun bounded ((count Int) (last Int)) Bool (<= (+ seq (- count 1 i)) last))
(declare-const next Int)
(push)
(assert (and (bounded n latest) (> next latest) (not (bounded (+ n 1) next))))
(check-sat)
(pop)

; 头部淘汰时 n 和保留元素的 i 同减一，距末尾的项数不变。
; 若优化跳过了应当交付的项，它应同时位于起点之前且严格晚于检查点。
(define-fun skip () Int (- n (- latest checkpoint)))
(define-fun start () Int (ite (> skip 0) skip 0))
(push)
(assert (and (bounded n latest) (< i start) (> seq checkpoint)))
(check-sat)
(pop)

; 环形数组的逻辑偏移最多回绕一次。验证未满时追加不覆盖任何保留项。
(declare-const capacity Int)
(declare-const head Int)
(assert (and (<= n capacity) (<= 0 head) (< head capacity)))
(define-fun wrap ((x Int)) Int (ite (< x capacity) x (- x capacity)))
(push)
(assert (and (< n capacity) (= (wrap (+ head i)) (wrap (+ head n)))))
(check-sat)
(pop)

; 验证淘汰最老一项后，保留元素的新位置与原槽位一致。
(push)
(assert (> i 0))
(assert (distinct (wrap (+ head i)) (wrap (+ (wrap (+ head 1)) (- i 1)))))
(check-sat)
(pop)

; 4d98fba3。同一会话中拒绝旧快照，选用实际检查点，合并前不接受任一基线已包含的事件。
(declare-const snapshot Int)
(define-fun accepted () Int (ite (> checkpoint snapshot) checkpoint snapshot))
(assert (distinct (> seq accepted) (and (> seq checkpoint) (> seq snapshot))))
(check-sat)
