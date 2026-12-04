# Alliance Work — Hướng dẫn quy trình làm việc

Mở project bằng giao diện native của Paseo, chọn profile **Alliance HQ / Supervisor / Lead / Peer / Lens**, rồi giao việc trực tiếp trong chat.

## Mở 1 HQ quản lý nhiều project (`~/alliance-workspace`)

Nếu bạn muốn **chỉ nói chuyện với 1 HQ duy nhất** để điều phối toàn bộ các repo trên máy:

1. Mở Paseo UI → bấm **Add project** → trỏ đúng vào thư mục **`~/alliance-workspace`** (do installer tự tạo sẵn cùng `AGENTS.md`, `PROJECTS.md`, `notes/`, `reports/`).
2. Cập nhật bảng **`PROJECTS.md`** (tên project → đường dẫn repo trên máy), hoặc bảo chính HQ quét thư mục code của bạn để cập nhật.
3. Tạo **1 agent HQ duy nhất** trong project đó (ví dụ `alliance-claude-hq`, `alliance-codex-hq` hoặc `alliance-agy-hq`, effort **`high`**) và giao mọi đầu việc tại đây. HQ sẽ không code trong `~/alliance-workspace`, mà tự gọi `create_workspace(isolation: "local", path: "<repo>")` để mở Lead/Peer/Lens đúng vào từng repo đích và báo kết quả tập trung lại cho bạn.

Trên macOS, sau khi [bật Devin ACP và đăng nhập theo role](operations.md#devin-acp-on-macos),
Lead có thể giao việc cho `alliance-devin-peer` giống các harness khác trong cùng room.

## Room tự động & màn hình theo dõi

Chưa có room cho thư mục thì Alliance tự tạo khi mở profile; đã có thì dùng lại (kể cả Git
worktree khớp duy nhất một room của repository). Nếu nhiều room cùng repo gây mơ hồ, thêm đúng
đường dẫn bằng **Alliance Work → Add project**.

Màn hình **Alliance Work** ở sidebar Paseo gồm 2 tab gọn:

- **Rooms:** lọc `all`, `working`, `attention`, `idle`, tìm theo tên room/member, bật **Show archived**,
  **Refresh**, xem thanh tổng hợp (`Awaiting decision`, `Needs Human`, `Open obligations`), theo dõi
  live tool activity 0-token của từng member đang chạy, danh sách nghĩa vụ mở theo từng room, và bấm
  thẳng vào member để mở đúng session native.
- **Accounts & Pools:** xem usage, pool và binding cho Claude/Codex trên host đang chọn.

Ngoài ra, badge **Alliance Attention** ở sidebar báo các project có `Needs Human`, Supervisor suy
giảm hoặc member bị stall; timeline của HQ nhận thẻ cảnh báo `alliance-alert` **không tốn lượt LLM**
(0 prompt).

Agent ở trạng thái `idle` chỉ có nghĩa là không đang chạy lượt hiện tại — không đồng nghĩa công
việc đã được nghiệm thu. Assignment, evidence và biên bản quyết định lưu dưới
`~/.alliance-work/rooms/<room-id>/`.

## Phân vai, kiến trúc SLP 3 tầng & 2 nguyên tắc Demonthorn

Mỗi role nhận prompt biên dịch 3 tầng theo `shared/slp.mjs` với ngân sách từ cứng (`hq`/`lead` ≤
2200, `supervisor` ≤ 1950, `peer` ≤ 1200, `lens` ≤ 1000) và **không rò rỉ ngữ cảnh**:

- **Tầng 1 (cả 5 role):** `agent-ownership.md` + [12 luật kỹ thuật lõi](../room/policies/engineering-laws.md).
- **Tầng 2 (trừ Lens):** `operating-contract.md`.
- **Tầng 3 (chỉ HQ, Lead, Supervisor — không nạp vào Peer/Lens):** `owner-duties.md`, mang sẵn
  **8 anti-pattern lập kế hoạch & thực thi**, luật **chống thiên vị** (viết brief/phương án ở ngôi
  thứ nhất, không trích uy quyền hay tên model), **kiểm chứng 2 trục** (đúng hợp đồng + sạch kiến
  trúc, đồng thời đo lợi ích người dùng trước/sau tách biệt với unit test), và kỷ luật review từ
  vòng 2 trở đi (chỉ rework lỗi P0/P1 đã tái hiện; sau 2 vòng rework cùng lớp lỗi phải sửa cơ chế
  gốc).

Chi tiết vai trò và cổng tạo agent xem ở [Roles, SLP prompts and creation gates](operations.md#roles-slp-prompts-and-creation-gates):

- **HQ:** đầu mối của Human cho một project hoặc nhiều repo trong `~/alliance-workspace`. Làm rõ
  mục tiêu, giữ **bảng yêu cầu** (`requirement -> owner -> evidence/status`) từ đầu đến khi đóng,
  tạo trực tiếp Peer/Lens cho việc gọn hoặc mở một **Lead** (và tùy chọn một **Supervisor**) trong
  repo đích. HQ không tự code (trừ ngoại lệ Human giao rõ), nghiệm thu sản phẩm và duyệt PR sửa
  workflow của Supervisor.
- **Lead:** owner kỹ thuật duy nhất của repo. Chia lane theo **domain và kết quả**, viết brief
  (`alliance-write-brief`), tích hợp worktree, nghiệm thu kỹ thuật cho Peer/Lens và nghiệm thu
  tổng hợp trước khi báo HQ. Tái dùng Lead sẵn có thay vì mở Lead mới.
- **Peer (Worktree, không rào file):** thực thi một kết quả độc lập. **Tuyệt đối không rào file**
  ("chỉ được sửa file X/Y" để né conflict): một Peer có thể dùng chung checkout với Lead, còn từ 2
  writer song song trở lên bắt buộc tách Git worktree bằng `create_workspace`
  (`isolation: "worktree"`, không chạy `git worktree add` tay). Mỗi Peer được sửa đủ mọi tầng
  domain cần (core, CLI, docs, test liên tầng) thay vì viết shim đối phó; **Lead chịu trách nhiệm
  xử lý merge conflict lúc tích hợp**.
- **Lens:** phản biện độc lập với ngữ cảnh sạch (mặc định chỉ đọc, không nạp `operating-contract`,
  `owner-duties` hay `lessons.md`, không gắn Paseo MCP).
- **Supervisor (Safe Workflow Maintainer — 0% business logic sản phẩm):** vai tùy chọn, tạo **0
  agent**, không sửa code sản phẩm và không quyết định nghiệm thu. Supervisor làm 3 việc:
  1. **Audit khi có anomaly** từ Watcher/Observer (rework ≥ 3 vòng, stall, deadlock, compact ≥ 2
     lần, quota/sign-in hold, tụt effort, va chạm cùng checkout).
  2. **Audit cả sprint chạy xanh** khi Human hoặc HQ yêu cầu sau sprint, dùng `alliance-friction`
     để bắt điểm mù âm thầm (shim do rào file `SHIM_FENCE`, bỏ sót test/docs liên tầng, pass hình
     thức `PROXY`, quy trình rườm rà) và gắn nhãn hồi cứu **`keep` / `simplify` / `remove`** cho
     từng cơ chế vận hành.
  3. **Ghi bài học & chuẩn bị PR workflow an toàn:** ghi bài học bền vào `<repo>/.alliance/lessons.md`
     (và bẫy xuyên repo vào `<home>/lessons.md`; HQ nạp tối đa 300 từ, Lead/Peer/Supervisor 600
     từ, Lens không nạp), đồng thời chuẩn bị patch nâng cấp `.alliance/skills`, prompt hoặc công cụ
     điều phối trên **nhánh/worktree tách riêng** (có thể revert) để Human hoặc HQ duyệt trước khi
     merge/reload.

## Phối hợp, bàn giao và giám sát native 0-token khi AFK

Alliance loại bỏ hoàn toàn các vòng lặp tự tiếp tục (`autonomy`) và timer-heartbeat đánh thức LLM
định kỳ. Thay vào đó dùng `notifyOnFinish` native của Paseo, theo dõi stream 0-token (`timeline.subscribe`),
và 2 lệnh gọn (chi tiết trong
[Telling, handback and zero-token monitoring](operations.md#telling-handback-and-zero-token-monitoring)):

```sh
alliance-work tell <agent-id> (--file <path> | <message...>) [--interrupt]
alliance-work handback [--agent ID] --phase active|review|blocked|waiting|archived --reason TEXT
```

- **`tell`:** gửi thông điệp tới member đang sống. Mặc định dùng chế độ không ngắt ngang (`steer`);
  chỉ dùng `--interrupt` khi có rủi ro gây hại hoặc vòng lặp vô tận. Chặn bẫy stdin `-`, file rỗng,
  member đã archive hoặc đang chờ permission.
- **`handback`:** sau khi lưu artifact và chạy `verify`, member ghi
  `alliance-work handback --phase review --reason TEXT` (hoặc `--phase blocked` nếu kẹt quyết định/quyền
  bên ngoài) rồi kết thúc lượt — không cần gửi thêm prompt bàn giao riêng.
- **Theo dõi Paseo-native 0-token & giám sát semantic drift cho Supervisor:**
  - Plugin tự subscribe `timeline.subscribe` khi `lead`/`peer`/`lens` đang chạy (**0 token LLM** khi
    chạy bình thường): bắt tức thì **silent hang** (≥ 15 phút không có event mới), **tool failure loop**
    (≥ 4 lỗi liên tiếp hoặc 3 lỗi giống nhau), và **scope drift** (Peer/Lens sửa file ngoài workspace/artifacts/tmp).
  - Các mốc công việc lớn (`drift_check`: sửa nhiều file/nhiều tool call trong lượt) và bất thường được
    gom digest gửi cho **Supervisor** rảnh để soi **semantic drift** so với brief/Constraints, góp ý 1
    lần qua `tell` và đúc rút thành bài học bền vào `.alliance/lessons.md` hoặc PR tối ưu workflow.
  - **HQ không bao giờ bị đánh thức theo đồng hồ** — chỉ nhận thẻ cảnh báo `alliance-alert` 0-token
    trên timeline và chỉ thức khi Lead/Peer xong (`notifyOnFinish`) hoặc có escalation thật.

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
alliance-work accept --agent ID --report /abs/report.json [--dry-run]
alliance-work accept --agent LEAD_ID --report /abs/runtime-report.json --product /abs/journey.json [--integration /abs/plan.json] [--dry-run]
alliance-work reject --agent ID --reason 'Thiếu bằng chứng...' [--rework 'Sửa cụ thể...' | --park]
alliance-work close --agent ID[,ID...] --reason 'Đã thay bằng lane mới'
```

- `verify` mặc định `--kind test` (`runtime` cho hành vi runtime thật, `analysis` cho bundle phân
  tích), khóa chặt checkout, `HEAD`/`--base`, file tracked/untracked, `--input`, `--artifact` và
  `--unverified` vào report nằm ngoài thư mục code. Code đổi trong lúc chạy sẽ trả `STALE`.
- `accept` kiểm tra đúng report `verify` in ra, tự nhận diện Git worktree cùng repository (giữ nguyên
  checkout và `HEAD` SHA), hỗ trợ `--dry-run` để kiểm toàn bộ blocker trước khi ghi, và
  `--analysis-root` cho bundle phân tích ngoài Git. Peer/Lens/Supervisor đóng bằng technical accept;
  Lead/HQ yêu cầu product accept (`--product JOURNEY.json` với `runtime` report) hoặc quyết định từ
  Human ([chi tiết](operations.md#closing-work-by-decision), [product acceptance](operations.md#product-acceptance)).
- `reject --rework TEXT` vừa ghi reject vừa gửi yêu cầu làm lại qua `tell` trong một bước; bỏ
  `--rework` sẽ in cảnh báo rõ để tránh bỏ quên child ở trạng thái idle (thêm `--park` nếu cố ý để
  chờ). Chạm 3 lần reject sẽ gửi anomaly cho Supervisor.
- `close` dùng cho lane kết thúc không đánh giá chất lượng (bị thay thế, hủy, park).
- Sau khi `accept` hoặc `close` và `lifecycle.state` báo `archivable` (không còn nghĩa vụ mở hay
  blocker), owner merge code, dọn worktree sạch và archive session bằng native `archive_agent`.
- Nhãn quyết định phân biệt **AI · role · harness · runtime model** (đọc từ runtime thật tại thời
  điểm quyết định, hoặc **unknown model** nếu thiếu) với **Human**.

## Nghĩa vụ bền vững, bàn giao owner & an toàn mã nguồn

- **12 luật lõi & phục hồi sau compact:** prompt đầu tiên của mỗi member được ghi nguyên văn vào
  `assignments/<id>.md`. Khi mở session, `$ALLIANCE_CONTEXT` chứa snapshot phục hồi (assignment,
  phase, nghĩa vụ mở). Khi Paseo compact, Alliance gửi lời nhắc regrounding đọc lại assignment,
  bảng yêu cầu và `obligations list`, đồng thời khuyến nghị xoay sang session mới ở mốc ≥ 2 lần
  compact.
- **Nghĩa vụ bền vững (`obligations`):** lưu đầu việc quan trọng cần sống qua nhiều session/archive
  ([schema](operations.md#durable-obligations)):

```sh
alliance-work obligations add --file obligation.json
alliance-work obligations action --file action.json   # observe | reconcile | handoff | fulfill | cancel
alliance-work obligations list [--owner ID|Human]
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
`mechanical`):

- **Lọc sống & né quota:** HQ/Lead chỉ nhận bảng route đã lọc theo harness đang cài, catalog sống
  và trạng thái quota; chạy `alliance-work route resolve --tier TIER [--role ROLE]` để lấy exact
  `provider/model` + `effort` ngay khi quota đổi giữa phiên.
- **Kiểm tra lệch & chỉnh UI:** chạy `alliance-work models show`, `alliance-work models doctor`,
  hoặc mở **Alliance Work → Model routing** để sửa chuỗi fallback và xem trước kết quả sống.
- Bỏ model thì ưu tiên danh sách `economical` trong `routing.json` (fallback sang `economicalModel`);
  bỏ effort thì **HQ**, **Lead** và **Lens** mặc định `high` khi model hỗ trợ (hạ HQ/Lead xuống dưới
  `high` sẽ hiện cảnh báo ở `status`, Rooms UI và Observer). Xem [chi tiết](operations.md#model-and-effort-choice)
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
  (tùy chọn) `disabledBundled` trong `.alliance/skills.json` của repo/worktree. Năm playbook đi kèm
  trong `room/skills.json`: `alliance-test-audit`, `alliance-blast-radius`, `alliance-write-brief`,
  `alliance-lens` và `alliance-friction`. Session mới của Codex, Claude và Pi tự nạp đúng selection;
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
