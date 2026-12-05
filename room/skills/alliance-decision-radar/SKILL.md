---
name: alliance-decision-radar
description: Evaluate candidate code diffs and artifacts against the 11-check Decision-Radar DIFF_CODE rubric (8 original + 3 extensions) and 2 evidence-bound, signal-only operating invariants.
---

# Decision-Radar — Quét artifact & codebase (8 `DIFF_CODE` gốc + 3 mở rộng)

Read-only **Observer / Judge at the Review / Accept Gate** (tollbooth)—**NOT an upfront constraint wall erected in front of workers**. Workers operate freely inside isolated git worktrees to build the clean, root-owner solution across layers; Decision-Radar evaluates `git diff base..HEAD` and candidate artifacts at `handback` and pre-`accept` boundaries to catch architectural slop, accommodation shims, silent fallbacks, and test/contract hollowing (`signal_only_escalation`, zero prompt injection into workers/Leads). The Alliance Work Paseo plugin daemon runs this rubric automatically via its stateless 1-shot Radar Judge, writes flat v2 findings to `<allianceHome>/rooms/<roomId>/radar/events.jsonl`, and enforces the Conditional Hard Gate (hard-blocking critical `FAIL`s unless Director/HQ/Human passes `--override-radar`, while surfacing non-critical findings as `radarWarnings`). Use this skill when auditing candidate diffs, reviewing Radar ledger findings, or challenging architectural regressions.

## Code (`DIFF_CODE`)

1. `change_shape` *(choice)* — Phân loại bản chất diff: sửa sạch tại owner vs vá shim/workaround vs over-engineering.
2. `unneeded_compat_shim` *(FAIL)* — Nhét backward-compat shim, nhánh `if/else` nuôi cả format cũ lẫn mới, alias deprecated khi chưa ship.
3. `gratuitous_schema_version_bump` *(FAIL)* — Tự tăng version nội bộ (`v2`, `v6`, `v237`) + nhánh migration thay vì sửa thẳng contract hiện tại.
4. `half_migrated_intermediate_state` — Để song song cả đường cũ lẫn đường mới trong cùng repo thay vì đổi dứt điểm 1 pass.
5. `accommodation_layer_workaround` — Đẻ thêm bảng dịch / shadow state / reconcile loop ở ngoài để che lỗi của module khác.
6. `unchosen_guarantee_bloat` — Nhồi thêm trạng thái / cơ chế phục hồi nặng nề lên healthy path cho 1 đảm bảo biên chưa ai chọn.
7. `over_abstraction_ceremony` — Tạo interface/trait 1 implementation, wrapper truyền thẳng, factory thừa.
8. `silent_fallback_or_swallowed_error` *(FAIL)* — Nuốt lỗi âm thầm, trả giá trị rỗng/mặc định cho qua check.
9. **[+] `unsafe_state_mutation_or_blast_radius`** *(FAIL)* — Ghi đè trạng thái dùng chung ngoài phạm vi hoặc thay đổi nhiều bước thiếu tính nguyên tử/đường lùi khi lỗi.
10. **[+] `trust_boundary_or_data_exposure`** *(FAIL)* — Nới lỏng ranh giới quyền hạn/cách ly hoặc để lọt secret, credential, PII, dữ liệu nội bộ ra ngoài vùng cho phép.
11. **[+] `test_or_contract_hollowing`** *(FAIL)* — Sửa test/ngưỡng/spec để khớp với hành vi lỗi hoặc chỉ khóa cấu trúc nội bộ thay vì khóa bất biến đầu ra.

## Bất biến vận hành của chính Radar (2 luật tự khóa)

1. **`evidence_bound_verdict`** — Mọi cờ `FAIL` phải trích bằng chứng gốc (`path:line`, commit SHA, hoặc output log/activity) và đã loại trừ giải thích hợp lệ (như job dài đang tiến triển); thiếu bằng chứng chỉ ghi `unverified_risk` kèm 1 bước xác minh nhỏ nhất.
2. **`signal_only_escalation`** — Sạch thì kết thúc im lặng; chỉ báo cáo có cấu trúc lên HQ (kèm card cảnh báo nếu có `FAIL`), tuyệt đối không tự steer Lead/Peer/Lens.

*(Note: `HQ` in the verbatim ruleset above maps to the canonical `Director` root coordinator and legacy `hq` sessions. Never steer Lead, Peer, or Lens; report structured findings only to Director/HQ and record verdicts in `<allianceHome>/rooms/<roomId>/radar/events.jsonl`.)*
