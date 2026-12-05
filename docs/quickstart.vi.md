# Alliance Work — Hướng dẫn quy trình làm việc

Mở project bằng giao diện native của Paseo, chọn profile **Alliance Director** (hoặc alias cũ **HQ**), **Supervisor / Lead / Peer / Lens**, rồi giao việc trực tiếp trong chat.

## Mô hình phân cấp & mở 1 Director duy nhất (`~/.alliance-work` & `~/alliance-workspace`)

Mô hình chuẩn của Alliance Work là:
**`Human <-> Director (~/.alliance-work) -> Lead (1 per repo) -> Peer/Lens (in worktree)`**.

- **Singleton Director & Lead:** toàn cục chỉ được tồn tại **duy nhất 1 Director** (hoặc alias `hq`
  cũ) đang sống, và mỗi repo/subproject chỉ có **tối đa 1 Lead** đang sống. Cổng tạo agent
  (`server/role-gate.ts`) tự chặn mở trùng và báo rõ ID đang hoạt động để tái dùng hoặc archive.
  Các room/store/provider `alliance-<harness>-hq` cũ vẫn tương thích ngược hoàn toàn như alias của
  `director`.
- **Hợp đồng giao tiếp với Human (chống báo cáo dài dòng):** mọi báo cáo từ Director (và HQ cũ) gửi
  cho Human **tối đa 10 dòng**, chỉ trả lời đúng **3 câu hỏi lõi**: (1) **Status** (`Done` /
  `Blocked` / `In Progress`), (2) **Kết quả verify** (test pass/fail, chỉ số đo được), và
  (3) **Quyết định / hành động cần Human** (nếu có). **Cấm** đổ raw hash (`commit hash`, `AST ID`,
  telemetry ID, SHA-1/SHA-256) trừ khi Human yêu cầu `--verbose` hoặc lệnh debug, và **cấm** cosplay
  giải trình dài dòng. Mọi diff, hash và log chi tiết ghi vào `~/.alliance-work/reports/<report>.md`
  và chỉ gửi đường dẫn ngắn cho Human.

Để điều phối toàn bộ repo trên máy qua **1 Director duy nhất**:

1. Mở Paseo UI → bấm **Add project** → trỏ vào **`~/alliance-workspace`** (do installer tạo sẵn cùng `AGENTS.md`, `PROJECTS.md`, `notes/`, `reports/`).
2. Cập nhật bảng **`PROJECTS.md`** (tên project → đường dẫn repo trên máy), hoặc bảo Director quét thư mục code của bạn để cập nhật.
3. Tạo **1 agent Director duy nhất** (ví dụ `alliance-claude-director`, `alliance-codex-director` hoặc `alliance-agy-director`, effort **`high`**; các profile `alliance-*-hq` cũ vẫn dùng được như alias). Director không code trực tiếp trong `~/alliance-workspace`, mà tự gọi `create_workspace(isolation: "local", path: "<repo>")` để mở/tái dùng **1 Lead** cho từng repo đích (hoặc 1 Peer/Lens cho việc gọn) và tổng hợp ngắn gọn về cho bạn.

Trên macOS, sau khi [bật Devin ACP và đăng nhập theo role](operations.md#devin-acp-on-macos),
Lead có thể giao việc cho `alliance-devin-peer` giống các harness khác trong cùng room.

## Room tự động & màn hình theo dõi

Chưa có room cho thư mục thì Alliance tự tạo khi mở profile; đã có thì dùng lại (kể cả Git
worktree khớp duy nhất một room của repository). Nếu nhiều room cùng repo gây mơ hồ, thêm đúng
đường dẫn bằng **Alliance Work → Add project**.

Màn hình **Alliance Work** ở sidebar Paseo gồm 3 tab gọn:

- **Rooms:** lọc `all`, `working`, `attention`, `idle`, tìm theo tên room/member, bật **Show archived**,
  **Refresh**, xem thanh tổng hợp (`Awaiting decision`, `Needs Human`, `Open obligations`), theo dõi
  live tool activity 0-token của từng member đang chạy, danh sách nghĩa vụ mở theo từng room, và bấm
  thẳng vào member để mở đúng session native.
- **Accounts & Pools:** xem usage, pool và binding cho Claude/Codex trên host đang chọn.
- **Observer:** cấu hình tầng **System 1** (`/v1/decisions` hoặc `jev-native`, lưu API key tách riêng
  `0600` trong `credentials/observer.json`), tầng **System 2** mạnh (`observer-verify` — ưu tiên
  Opus / Neon ở effort `high`+, chặn pin model yếu/nhanh), giới hạn quét `srcwalk` và kiểm thử
  endpoint trực tiếp.

Ngoài ra, badge **Alliance Attention** ở sidebar báo các project có `Needs Human`, Supervisor suy
giảm hoặc member bị stall; timeline của HQ nhận thẻ cảnh báo `alliance-alert` **không tốn lượt LLM**
(0 prompt).

Agent ở trạng thái `idle` chỉ có nghĩa là không đang chạy lượt hiện tại — không đồng nghĩa công
việc đã được nghiệm thu. Assignment, evidence và biên bản quyết định lưu dưới
`~/.alliance-work/rooms/<room-id>/`.

## Phân vai, kiến trúc SLP 3 tầng & 2 nguyên tắc bảo toàn workflow

Mỗi role nhận prompt biên dịch 3 tầng theo `shared/slp.mjs` với ngân sách từ cứng (`director`/`hq`
≤ 2400, `lead` ≤ 2300, `supervisor` ≤ 2100, `peer` ≤ 1200, `lens` ≤ 1000) và **không rò rỉ ngữ cảnh**:

- **Tầng 1 (mọi role):** `agent-ownership.md` + [12 luật kỹ thuật lõi](../room/policies/engineering-laws.md).
- **Tầng 2 (trừ Lens):** `operating-contract.md`.
- **Tầng 3 (chỉ Director/HQ, Lead, Supervisor — không nạp vào Peer/Lens):** `owner-duties.md`, mang sẵn
  **8 anti-pattern lập kế hoạch & thực thi**, luật **chống thiên vị** (viết brief/phương án ở ngôi
  thứ nhất, không trích uy quyền hay tên model), **kiểm chứng 2 trục** (đúng hợp đồng + sạch kiến
  trúc, đồng thời đo lợi ích người dùng trước/sau tách biệt với unit test), và kỷ luật review từ
  vòng 2 trở đi (chỉ rework lỗi P0/P1 đã tái hiện; sau 2 vòng rework cùng lớp lỗi phải sửa cơ chế
  gốc).

Chi tiết vai trò và cổng tạo agent xem ở [Roles, SLP prompts and creation gates](operations.md#roles-slp-prompts-and-creation-gates):

- **Director (alias cũ `HQ`):** đầu mối duy nhất toàn cục của Human tại `~/.alliance-work` /
  `~/alliance-workspace`. Làm rõ mục tiêu, giữ **bảng yêu cầu** (`requirement -> owner ->
  evidence/status`), mở/tái dùng **tối đa 1 Lead/repo** (hoặc Peer/Lens cho việc gọn), nghiệm thu
  sản phẩm, xử lý thẻ cảnh báo Radar `FAIL` và trả lời Human theo **Hợp đồng giao tiếp ≤ 10 dòng**
  (đẩy log/diff/hash vào `~/.alliance-work/reports/<report>.md`).
- **Lead:** owner kỹ thuật **duy nhất của từng repo** (singleton theo repo). Viết brief
  (`alliance-write-brief`) theo **Objective / Behavior Scope** — **CẤM** liệt kê
  `"Files you own / Files you must not touch"` (File Path Scope). Brief chuẩn chỉ gồm 4 phần:
  (1) **Bounded Outcome**, (2) **Invariants** (ràng buộc bắt buộc nguyên văn), (3) **Test Oracle
  (Frozen Gate)** (lệnh/tiêu chí nghiệm thu cụ thể), (4) **Isolated Worktree**; quản lý Peer/Lens,
  xử lý merge conflict lúc tích hợp và nghiệm thu kỹ thuật trước khi báo gọn lên Director.
- **Peer (Worktree, không rào file):** thực thi một kết quả độc lập theo **Objective / Behavior
  Scope**. **Tuyệt đối không rào file** (path-locking sẽ đẻ ra **Accommodation Layer Shims** —
  wrapper/alias tạm — và **điểm mù liên tầng** như test kề cận không sửa, docs/CLI lệch pha, gãy
  cross-layer): một Peer có thể dùng chung checkout với Lead, còn từ 2 writer song song trở lên bắt
  buộc tách Git worktree bằng `create_workspace` (`isolation: "worktree"`, không chạy
  `git worktree add` tay). Không truyền `/tmp`, `/var/tmp` hay `$ALLIANCE_SCRATCH` làm `cwd` khi tạo
  agent con (giữ `cwd` repo hoặc mở worktree qua `create_workspace`; chỉ lưu file tạm vào
  `$ALLIANCE_SCRATCH`). Mỗi Peer được tự do sửa mọi tầng cần thiết (core, CLI, docs, test liên tầng)
  để ra giải pháp gốc sạch; **Lead chịu trách nhiệm xử lý merge conflict lúc tích hợp**.
- **Lens:** phản biện độc lập với ngữ cảnh sạch (mặc định chỉ đọc, không nạp `operating-contract`,
  `owner-duties` hay `lessons.md`, không gắn Paseo MCP).
- **Supervisor (Safe Workflow Maintainer chỉ đọc, gọi theo yêu cầu — 0% business logic sản phẩm):**
  **không bao giờ tự spawn** (giám sát 24/7 đã chạy sẵn trong Radar plugin của daemon), tạo **0
  agent**, bị khóa về **15 tool Paseo chỉ đọc** (không `send_agent_prompt`), và **tuyệt đối không
  steer** Lead/Peer/Lens. Chỉ mở theo yêu cầu sau sprint hoặc khi cần điều tra sâu sổ Radar:
  1. **Đọc sổ Radar (`rooms/<id>/radar/events.jsonl`)** cùng log/brief/diff/verify qua
     `alliance-room-radar`, `alliance-decision-radar` và `alliance-friction`.
  2. **Audit cả sprint chạy xanh** khi Human hoặc Director yêu cầu để bắt điểm mù âm thầm
     (`SHIM_FENCE`, bỏ sót test/docs liên tầng, pass hình thức `PROXY`, quy trình rườm rà) và gắn
     nhãn hồi cứu **`keep` / `simplify` / `remove`**, chỉ báo cáo có cấu trúc lên **Director** (im
     lặng nếu sạch).
  3. **Ghi bài học & chuẩn bị PR workflow an toàn:** ghi bài học bền vào `<repo>/.alliance/lessons.md`
     (và bẫy xuyên repo vào `<home>/lessons.md`; Director/HQ nạp tối đa 300 từ, Lead/Peer/Supervisor
     600 từ, Lens không nạp), đồng thời chuẩn bị patch nâng cấp `.alliance/skills`, prompt hoặc công
     cụ điều phối trên **nhánh/worktree tách riêng** để Human/Director duyệt trước khi merge/reload.

## Phối hợp, bàn giao và giám sát native 0-token khi AFK

Alliance loại bỏ hoàn toàn các vòng lặp tự tiếp tục (`autonomy`) và timer-heartbeat đánh thức LLM
định kỳ. Thay vào đó dùng `notifyOnFinish` native của Paseo, theo dõi stream 0-token (`timeline.subscribe`),
và 2 lệnh gọn (chi tiết trong
[Telling, handback and zero-token monitoring](operations.md#telling-handback-and-zero-token-monitoring)):

```sh
alliance-work tell <agent-id> (--file <path> | <message...>) [--caller NAME] [--interrupt]
alliance-work handback [--agent ID] --phase active|review|blocked|waiting|archived --reason TEXT
```

- **`tell`:** gửi thông điệp tới member đang sống. Mặc định dùng chế độ không ngắt ngang (`steer`);
  chỉ dùng `--interrupt` khi có rủi ro gây hại hoặc vòng lặp vô tận. Chặn bẫy stdin `-`, file rỗng,
  member đã archive hoặc đang chờ permission. Thêm `--caller poke` cho Paseo MCP Gateway sẽ chỉ cho
  phép gọi Director/HQ và bọc yêu cầu theo hợp đồng JSON ngắn gọn.
- **`handback`:** sau khi lưu artifact và chạy `verify`, member ghi
  `alliance-work handback --phase review --reason TEXT` (hoặc `--phase blocked` nếu kẹt quyết định/quyền
  bên ngoài) rồi kết thúc lượt — không cần gửi thêm prompt bàn giao riêng.
- **Radar Plugin nhúng trực tiếp 24/7 (Observer / Judge tại Review / Accept Gate & Conditional Hard Gate):**
  - **Định vị chính xác:** Radar là **Observer / Judge đứng tại cổng Review / Accept Gate** (trạm
    soát vé) — **KHÔNG phải bức tường ràng buộc dựng trước mặt worker**. Worker tự do xây giải pháp
    gốc sạch xuyên tầng trong git worktree cô lập; Radar chạy trực tiếp trong daemon plugin Paseo
    cho **100% room** (không tự spawn Supervisor, 0 timer polling) để bắt architectural slop,
    accommodation shims, silent fallback và test/contract hollowing (`signal_only_escalation`, tuyệt
    đối không bơm prompt vào worker/Lead; chi tiết ở
    [Plugin Radar engine and Conditional Hard Gate](operations.md#plugin-radar-engine-and-conditional-hard-gate)).
  - **Tầng 1 (0 token):** cảm biến tất định gắn vào `NativeActivityMonitor` (`timeline.subscribe`) và
    **4 hook native**: (1) **`brief`** (`agent.turn.before` lượt 1 → 5 check `room-radar:brief`),
    (2) **`scan`** (bất thường `silent-hang`, `tool-loop`, `scope-drift` hoặc mốc `drift_check` → 9
    check `room-radar:scan`), (3) **`handback` + `diff`** (`handback --phase review` +
    `agent.turn.after` của worker lẫn Director/HQ → 6 check `room-radar:handback` + 11 check
    `decision-radar:diff`), và (4) **Conditional Hard Gate** (`accept --dry-run` / `accept` **chặn
    cứng** 4 lỗi nghiêm trọng `dropped_objection_or_risk`, `unsafe_state_mutation_or_blast_radius`,
    `test_or_contract_hollowing`, `evidence_lacks_support` trừ khi **Director / HQ / Human** truyền
    `--override-radar "<lý do kỹ thuật >=16 ký tự>"` được ghi audit kép vào SQLite và
    `radar/events.jsonl`; các lỗi còn lại hiển thị `radarWarnings` mềm).
  - **Tầng 2 (1-shot judge JSON không trạng thái):** đánh giá đủ **20 check Room-Radar (15+5)** và
    **11 check Decision-Radar (8+3 `DIFF_CODE`)** theo tier `radar` trong `routing.json` (tự hạ về
    tầng 1 nếu offline).
  - **2 bất biến Demon khóa cứng bằng code & sổ JSONL v2 phẳng:** **`evidence_bound_verdict`** (mọi
    `WARN`/`FAIL` thiếu bằng chứng gốc `file:line`/commit SHA/diff hunk/log excerpt bị **tự loại bỏ**
    hoàn toàn; System 1 chỉ xuất xác suất số) và **`signal_only_escalation`** (khóa cứng `card-only`
    + Conditional Hard Gate, **tuyệt đối không bơm prompt/turn** vào worker, Lead hay Director;
    `PASS` im lặng hoàn toàn; `FAIL` gắn thẻ `alliance-alert` 0-token lên timeline Director/HQ).
    Mọi phát hiện và override ghi phẳng từng dòng v2 vào `~/.alliance-work/rooms/<id>/radar/events.jsonl`
    (0 dòng `PASS`).
  - **Observer System 1 → System 2 & quét `srcwalk`:** bật tùy chọn **System 1** (`/v1/decisions`
    hoặc Jev) để sàng lọc nhanh 31 câu hỏi chuẩn hóa rồi chỉ đẩy ca nghi ngờ sang **System 2** mạnh
    (Opus / Neon ở `high`+ effort, khóa cứng `card-only`, tự loại bỏ kết luận thiếu bằng chứng gốc
    và không bao giờ bơm prompt). Quản lý qua tab **Alliance Work → Observer** hoặc CLI
    `alliance-work observer status | test | scan [path] [--max-chunks N] [--force]` (dùng
    `srcwalk deps`, tự fallback về import graph có sẵn; xem
    [Observer pipeline and srcwalk sweep](operations.md#observer-pipeline-and-srcwalk-sweep)).

### Watcher & Observer tất định

Một vòng quét duy nhất mỗi 60 giây ([chi tiết](operations.md#deterministic-watcher-observer-and-alerts))
bảo vệ room mà không tự mở vòng lặp tốn token:

- **Tự từ chối approval sau 5 phút:** không ai bấm duyệt cho member non-HQ (HQ vẫn hỏi Human trực
  tiếp); yêu cầu duyệt treo quá 5 phút bị từ chối kèm hướng dẫn làm non-interactive (ví dụ dùng
  `alliance-work scratch clean` thay cho `rm -rf` có glob).
- **Cảnh báo stall sau 45 phút:** lượt chạy liên tục > 45 phút không kẹt approval được đánh dấu
  1 lần/lượt (`stalledMembers` + thẻ HQ + digest Supervisor).
- **Deadlock im lặng 10 phút, tối đa 3 lần → `needsHuman`:** nếu `lead`/`peer`/`lens` đã hoàn tất
  hoặc `handback --phase review` mà 10 phút chưa ai quyết định (và không còn child đang chạy),
  Watcher nhắc owner rảnh tối đa **3 lần** (mỗi 10 phút). Sau lần 3 (hoặc nếu không còn owner sống),
  hệ thống bật `needsHuman`, gắn thẻ cảnh báo lên HQ và **dừng hoàn toàn (0 prompt thêm)**.
- **Observer cho Supervisor:** chỉ chọn Supervisor khỏe mạnh nằm ngoài chuỗi sở hữu (`decisionChain`),
  gom các bất thường (`stall`, `deadlock`, `rework ≥ 3`, `compaction ≥ 2`, `quota`, `signin`,
  `effort`, `approval_timeout`) thành digest gửi khi Supervisor rảnh (không ngắt ngang lượt đang chạy).

## Evidence gắn candidate & đóng lane bằng quyết định

Mọi lane phải kết thúc bằng quyết định CLI rõ ràng (không tự accept chính mình; `supervisor`, `lens`
và `peer` không có quyền quyết định nghiệm thu):

```sh
alliance-work verify --scenario NAME [--kind test|runtime|analysis] [--base BASE_SHA] -- COMMAND ARGS
alliance-work accept --agent ID --report /abs/report.json [--override-radar TEXT] [--dry-run]
alliance-work accept --agent LEAD_ID --report /abs/runtime-report.json --product /abs/journey.json [--integration /abs/plan.json] [--override-radar TEXT] [--dry-run]
alliance-work reject --agent ID --reason 'Thiếu bằng chứng...' [--rework 'Sửa cụ thể...' | --park]
alliance-work close --agent ID[,ID...] --reason 'Đã thay bằng lane mới'
```

- `verify` mặc định `--kind test` (`runtime` cho hành vi runtime thật, `analysis` cho bundle phân
  tích), khóa chặt checkout, `HEAD`/`--base`, file tracked/untracked, `--input`, `--artifact` và
  `--unverified` vào report nằm ngoài thư mục code. Code đổi trong lúc chạy sẽ trả `STALE`.
- `accept` kiểm tra đúng report `verify` in ra, tự nhận diện Git worktree cùng repository (giữ nguyên
  checkout và `HEAD` SHA), hỗ trợ `--dry-run` (không ghi SQLite/JSONL) để kiểm toàn bộ blocker cùng
  **Conditional Hard Gate** (chặn cứng 4 lỗi critical Radar trừ khi Director/HQ/Human dùng
  `--override-radar "<lý do >=16 ký tự>"`; các lỗi còn lại báo `radarWarnings` mềm), và
  `--analysis-root` cho bundle phân tích ngoài Git. Peer/Lens/Supervisor đóng bằng technical accept;
  Lead/Director (hoặc HQ cũ) yêu cầu product accept (`--product JOURNEY.json` với `runtime` report)
  hoặc quyết định từ Human ([chi tiết](operations.md#closing-work-by-decision),
  [product acceptance](operations.md#product-acceptance)).
- `reject --rework TEXT` vừa ghi reject vừa gửi yêu cầu làm lại qua `tell` trong một bước; bỏ
  `--rework` sẽ in cảnh báo rõ để tránh bỏ quên child ở trạng thái idle (thêm `--park` nếu cố ý để
  chờ). Chạm 3 lần reject sẽ gửi anomaly cho Supervisor.
- `close` dùng cho lane kết thúc không đánh giá chất lượng (bị thay thế, hủy, park).
- Sau khi `accept` hoặc `close` và `lifecycle.state` báo `archivable` (không còn nghĩa vụ mở hay
  blocker), owner merge code, dọn worktree sạch và archive session bằng native `archive_agent`.
  Khi agent cuối cùng trong một Paseo workspace tạm (worktree hoặc scratch/temp) được archive,
  plugin tự archive workspace rỗng đó mà không bao giờ chạm tới thư mục project bền vững của người dùng.
- Nhãn quyết định phân biệt **AI · role · harness · runtime model** (đọc từ runtime thật tại thời
  điểm quyết định, hoặc **unknown model** nếu thiếu) với **Human**.

## Nghĩa vụ bền vững, bàn giao owner & an toàn mã nguồn

- **12 luật lõi & phục hồi sau compact:** prompt đầu tiên của mỗi member được ghi nguyên văn vào
  `assignments/<id>.md`. Khi mở session, `$ALLIANCE_CONTEXT` chứa snapshot phục hồi (assignment,
  phase, nghĩa vụ mở). Khi Paseo compact, Alliance gửi lời nhắc regrounding đọc lại assignment,
  bảng yêu cầu và `obligations list`, đồng thời khuyến nghị xoay sang session mới ở mốc ≥ 2 lần
  compact.
- **Nghĩa vụ bền vững (`obligations`):** lưu đầu việc quan trọng theo `scope` (`p0`/`milestone`/`backlog`), mặc định `obligations list` chỉ trả về mục `open` thuộc P0 + Active Milestone (tự chuyển `dormant` sau >24h không hoạt động + nén archive) ([schema](operations.md#durable-obligations)):

```sh
alliance-work obligations add --file obligation.json
alliance-work obligations action --file action.json   # observe | reconcile | handoff | reopen | fulfill | cancel
alliance-work obligations list [--owner ID|Human] [--room ID] [--scope p0|milestone|backlog] [--milestone NAME] [--include-dormant] [--all]
alliance-work obligations milestone [get | set NAME | clear] [--room ID]
alliance-work obligations history --key KEY
```

- **Chuyển owner (`members owner`):** tách quyền sở hữu công việc khỏi `parentId` native bằng CAS
  revision + file bằng chứng ([chi tiết](operations.md#responsibility-and-ownership)):

```sh
alliance-work members owner --agent LEAD_ID --owner HQ_ID --revision 0 --evidence /abs/handoff.md
```

- **An toàn mã nguồn (`workSafety`):** `alliance-work status` mở đầu bằng cảnh báo chỉ đọc nếu room
  đang dùng chưa có VCS (`no-vcs`), chưa có remote (`no-remote`), còn commit chưa push (`unpushed`),
  HEAD rời (`detached`), `core.bare` bị bật, worktree đã merge có thể dọn (`worktree-merged`), hoặc
  worktree tụt xa nhánh chính (`worktree-behind`).

## Model và effort

Owner tự chọn bất kỳ model và effort nào có trong catalog thật của role đích (riêng AGY chạy
native `agy acp`, chỉ cho phép Gemini và chọn effort ngay trong model ID). Định tuyến 3 lớp nằm
trong `<alliance-home>/routing.json` (install tạo sẵn từ `room/routing.json` nếu chưa có, update
không ghi đè), gồm chuỗi fallback theo capability tier (`orchestrate`, `code-standard`, `code-hard`,
`review-correctness`, `review-architecture`, `review-challenge` tự ép 2 họ model khác nhau,
`observer-verify`, `radar`, `mechanical`):

- **Lọc sống & né quota:** Director/HQ và Lead chỉ nhận bảng route đã lọc theo harness đang cài, catalog sống
  và trạng thái quota; chạy `alliance-work route resolve --tier TIER [--role ROLE]` để lấy exact
  `provider/model` + `effort` ngay khi quota đổi giữa phiên.
- **Kiểm tra lệch & chỉnh UI:** chạy `alliance-work models show`, `alliance-work models doctor`,
  hoặc mở **Alliance Work → Model routing** để sửa chuỗi fallback và xem trước kết quả sống.
- Bỏ model thì ưu tiên danh sách `economical` trong `routing.json` (fallback sang `economicalModel`);
  bỏ effort thì **Director**, **HQ**, **Lead** và **Lens** mặc định `high` khi model hỗ trợ (hạ
  Director/HQ/Lead xuống dưới `high` sẽ hiện cảnh báo ở `status`, Rooms UI và Observer). Xem [chi tiết](operations.md#model-and-effort-choice)
  và [cài đặt AGY](operations.md#agy-antigravity).

## HQ nhiều host

Workspace HQ giữ danh bạ host và con trỏ project. HQ dùng Paseo CLI với `--host` để đọc trạng thái
và gửi tin, luôn ghi rõ cặp `(host, agentId)` và coi host mất kết nối là trạng thái chưa biết.

## Auth và cập nhật

```sh
alliance-work auth status
alliance-work doctor
alliance-work update --check
alliance-work update
alliance-work deploy --host host-alpha --host host-beta --remember
alliance-work deploy --wait-idle 240 --hold --detach
alliance-work fleet status
```

Xem [cài đặt và auth](../README.md) và [vận hành](operations.md). Cập nhật tải từ repo public
`haohao3k/alliance-work`, chờ agent và workspace script idle rồi hot-reload plugin (không
bao giờ restart daemon đang chạy). Trên máy đang bận, dùng `--wait-idle MIN --hold` và làm theo
[quy trình cập nhật máy bận](operations.md#deploy-to-other-machines).

## Skill theo project, Accounts & Pools và MCP

- **Skill theo project (`.alliance/skills.json`):** đăng ký các thư mục `.agents/skills/<name>` và
  (tùy chọn) `disabledBundled` trong `.alliance/skills.json` của repo/worktree. Bảy playbook đi kèm
  trong `room/skills.json`: `alliance-test-audit`, `alliance-blast-radius`, `alliance-write-brief`,
  `alliance-lens`, `alliance-friction`, `alliance-room-radar` và `alliance-decision-radar`. Session mới của Codex, Claude và Pi tự nạp đúng selection;
  không nhập cấu hình từ daily profile ([chi tiết](operations.md#managing-project-skills)).
- **Account, pool và binding:** mở **Alliance Work → Accounts & Pools** trên từng host Paseo để
  xem usage Claude/Codex, lập pool theo model và gắn binding theo host/role/room. Mọi thao tác sửa
  đổi cần passphrase quản trị đặt trên terminal host bằng `alliance-work accounts set-passphrase`.
  Đổi account Claude tự chờ turn và tác vụ nền xong rồi mới chuyển, giữ nguyên lịch sử hội thoại
  ([Accounts and pools](operations.md#accounts-and-pools), [Claude accounts and quota](operations.md#claude-accounts-and-quota)).
- **MCP theo dự án:** chỉnh `<alliance-home>/scoped-mcp.json` để khai báo stdio MCP theo thư mục
  chuẩn của project, danh sách harness và bộ lọc tên tool `allow`/`deny` (`deny` ưu tiên; áp dụng
  cho session mới) ([chi tiết](operations.md#project-mcp-settings)).

## Tên workspace và agent

Workspace giữ tên do Human đặt; room mới tự lấy tên dự án (đổi bằng `alliance-work room name --kind KIND "..."`).
Owner tạo agent đặt tên theo mẫu `[role] [project] mục đích` (ví dụ
`[lead] [Example Radar] Hoàn thiện dashboard`). Không role nào có `update_agent` hay
`rename_workspace`, nên agent không tự đổi tên mình hoặc workspace.

## Demo Focus Board đã nghiệm thu

Project mẫu ở `~/Desktop/Projects-AI/Paseo/alliance-work-demo`, room **Focus Board · demo**.
Supervisor đã giao việc qua native Paseo cho Peer, nhận candidate, review và chạy lại **11/11 test**;
`npm start` cũng đã được kiểm tra. Host đã thao tác trên UI thật: thêm task, từ chối nội dung rỗng,
đổi trạng thái, lọc/xóa, reload giữ dữ liệu, dùng bàn phím và kiểm tra bố cục 390px/1280px.

- Candidate triển khai: `f20ebfb14bb9e95523ef28375012bfe84f17c76d`.
- Commit có `HANDOFF.md` hoàn chỉnh: `a589487e056efa30e0b3d35dd0f1e99fbea9b79f`; code ứng dụng giữ nguyên.
- Cả Peer và Supervisor đều **accepted** bằng Disposition riêng; trạng thái vẫn còn sau reload.

![Focus Board do Peer triển khai](assets/focus-board.jpg)

[Xem hoặc tải video demo](https://github.com/haohao3k/alliance-work/releases/download/v0.1.3/alliance-work-demo.mp4) · [Phụ đề tiếng Việt](https://github.com/haohao3k/alliance-work/releases/download/v0.1.3/alliance-work-demo.vi.vtt).
Video dùng các frame UI chụp thật, có phụ đề tiếng Việt; đã cắt thời gian chờ và các lượt cấp quyền lặp,
làm chậm một số thao tác ngắn để dễ theo dõi. Không phải bản ghi liên tục toàn phiên.

```sh
gh release download v0.1.3 --repo haohao3k/alliance-work --pattern alliance-work-demo.mp4
```

Bài này chạy model thật bằng **Codex Supervisor và Peer**. Claude/Pi đã được kiểm tra native home và
skill discovery, chưa chạy bài model acceptance này. Auth và giới hạn refresh nằm trong
[authentication](operations.md#authentication).
