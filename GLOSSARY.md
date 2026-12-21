# VansPod

VansPod 是學生使用的本機課堂入口。本檔只定義本專案的領域用語；沿用 `classroom-one-click-install/CONTEXT.md` 已有的名稱，但不沿用僅適用於 VS Code 擴充的儲存行為。加密技術與儲存格式屬於 ADR，不屬於領域詞彙。

## Language

**VansPod**:
學生在本機完成課堂連線、開發環境與本課資源安裝，以及 Model Switch 的入口。它透過 Router 的 Authorization Page 完成課堂連線，學生在那裡選 Nickname Redeem 或 Google。它不是 Router Portal，也不是 VS Code 課堂擴充。
_Avoid_: Portal、Codex plugin、把 VansPod 當成 Router 本身

**Nickname Redeem**:
學生在 Router 的 Authorization Page 用 Invite Code 與 Classroom Nickname 加入某個 Class Session。它和 Google 登入是兩個不同的身分，Router 不會把兩者合併。
_Avoid_: Google Sign-in Handoff、全班共用 API Key、在 VansPod 畫面上輸入暱稱

**Student ID Token**:
連線時 Router 隨 Classroom API Key 一起給的身分說明：Display Name、班級、Class Session，以及學生用暱稱還是 Google 加入。VansPod 只在連線當下讀出這些欄位存起來，用於顯示，不用它判斷金鑰還能不能用。
_Avoid_: 把它當成金鑰、存 Student ID Token 本身、用它判斷連線是否有效

**Classroom API Key**:
透過 Authorization Page 取得、屬於特定 Class Session 的課堂憑證；本機代理憑此向 Router 呼叫模型 API。它不是上游供應商金鑰，也不是 Invite Code。
_Avoid_: OpenAI／Anthropic 上游 API Key、Google token、Invite Code、在畫面上顯示金鑰明文

**Refused Classroom API Key**:
Router 明確拒絕、已不能再用的 Classroom API Key，分為「已過期」與「已失效」（無效或被停用）兩種。它只能以 Clear Classroom Connection 後重新連線取得的新 Classroom API Key 取代。
_Avoid_: 籠統稱為「重新載入失敗」、把學校過濾器或 Proxy 的封鎖頁面當成金鑰失效、要學生一直按更新

**Classroom Connection**:
VansPod 目前持有、指向一個 Class Session 的連線身分，包含 Classroom API Key 與恢復課堂辨識所需資訊。清除 Classroom Connection 不等於停止本機代理。
_Avoid_: Router Portal session、僅指一把 API Key、把「清除連線」當成「停止代理」

**Persistent Classroom Connection**:
可跨 VansPod 行程重新啟動恢復的 Classroom Connection；恢復後仍須依當時有效的 Session Model Allowlist 判定能否使用 Classroom 模式。
_Avoid_: 把存有憑證當成已確認模型可用、永久有效的登入

**Temporary Classroom Connection**:
只在當次 VansPod 行程期間有效的 Classroom Connection；重新啟動後不會自動恢復。
_Avoid_: 未加密的磁碟連線、可以跨重啟恢復的連線

**Class Label**:
已連線時顯示的課堂名稱標籤，由 Class 與 Class Session 名稱組成；不是 Classroom API Key 本體。
_Avoid_: 在畫面上展示 API Key、只顯示學生暱稱而稱為課堂名稱

**Session Model Allowlist**:
老師為單一 Class Session 指定、由 Router 回傳並強制執行的可用模型清單。VansPod 不以本機預設清單取代它。
_Avoid_: Router Model Template 全集、App 內建模型表、把 Allowlist 塞進 Course Catalog

**Client Model Catalog**:
VansPod 將當前 Session Model Allowlist 發布給某個 Client Route 後，在該客戶端可供學生選擇的模型目錄。學生在客戶端內從目錄選擇模型；VansPod 不把單一模型鎖定為該 Client Route 唯一可用模型。Client Model Catalog 是 Session Model Allowlist 的客戶端投影，不是另一個權威來源。
_Avoid_: VansPod 自行決定課堂可用模型、只發布單一模型、將客戶端當前選擇當成 Allowlist

**Client Route**:
一個可獨立選擇 Native 或 Classroom 連線的本機客戶端路由。Claude Code Client Route 同時包含共用官方設定的 Claude CLI 與通過驗證後的 Claude Desktop Code Local session；VS Code Chat Client Route 指 Visual Studio Code IDE 中可使用 BYOK 模型的 Chat、Agent 與 utility tasks，是另一個獨立路由，不要求 GitHub 登入或 Copilot plan。Claude Desktop 在本專案只指 Code 分頁的 Local session，不包含一般 Chat、Cloud、SSH 或 WSL session。
_Avoid_: 把客戶端稱為上游、把 VS Code Chat 當成 Claude Code 擴充、宣稱 VansPod 接管 VS Code inline code completion、semantic search 或 embeddings、宣稱 VansPod 接管所有 Claude Desktop 連線

**Client Route Health**:
單一 Client Route 的本機代理入口是否可用，以及新設定是否已被客戶端載入的狀態。綠色表示入口正常且可切換 Classroom；黃色表示設定已更新但客戶端尚待重啟或重載；紅色表示入口或設定恢復失敗，禁止 Classroom、模型與 adapter 操作；灰色表示未偵測到該客戶端，安裝後需重新載入偵測。不健康的 Client Route 不得切到 Classroom 或寫入課堂設定，但不影響其他健康 Client Route 的連線與切換。
_Avoid_: 一個 Client Route 失敗就停用所有客戶端、在代理入口不可用時仍寫入 Classroom 設定

**Model Upstream**:
VansPod 或其本機代理將模型請求送往的 Router 或模型供應端。它與發出請求的 Client Route 不同。
_Avoid_: VS Code Chat、Claude CLI、Claude Desktop、把客戶端與模型供應端都稱為上游

**Web Search**:
Router 在一個 Class Session 內，代學生的 Coding Agent 以查詢文字找出相關網頁的網路搜尋。它不是模型，不屬於 Session Model Allowlist；是否開放由老師對每個 Class Session 個別決定，預設不開放，並由 Router 強制執行。未開放時，Coding Agent 應直接告知學生，而不是自行逐站抓取網頁來代替搜尋。它只決定 Router 是否代為搜尋，不限制學生電腦自己的連網能力；Coding Agent 讀取一個已知網址的內容不是 Web Search，不受這個開關限制。
_Avoid_: 搜尋模型、把搜尋列進 Session Model Allowlist、學生自己的搜尋帳號、未開放時用 shell 逐站抓網頁代替搜尋、把讀取已知網址當成 Web Search、把關閉 Web Search 當成斷網

**Model Switch**:
每個 Client Route 各自的本機開關，讓它獨立使用 Classroom 模型或自己的 Native 模型。Classroom 模式以有效的 Classroom Connection 與 Session Model Allowlist 為前提；切換一個 Client Route 不改變另一個。重新開啟沿用各自上次的模式，開啟本身不代表從 Native 切到 Classroom；返回 Native 時恢復該 Client Route 原有的個人設定。
_Avoid_: 全域強制一起切換、把 Native 當成原本的第三方路由、沒有可用模型仍進入 Classroom

**Classroom Default Model**:
VS Code Chat 的 Client Route 在 Classroom 模式時，VS Code 使用者設定 `chat.defaultModel` 指向 Session Model Allowlist 的第一個 VCRouter 模型，讓新開的 Chat 對話自動使用課堂模型，不必重啟；已有內容的舊對話維持它自己的模型。VansPod 在 journal 記住學生原本的值，返回 Native 時只有設定仍是 VansPod 寫的值才還原或刪除，學生自己改過就不動；同一個模型已寫過時，重新啟動也不會再蓋掉學生自己改的值。與 classroom-one-click-install 擴充同一套規則（擴充 ADR 0018）。
_Avoid_: 改 `state.vscdb` 強切目前對話, 透過擴充 URI 代為切換, 返回 Native 時無條件刪掉學生自己設的 `chat.defaultModel`, 把寫入 `chat.defaultModel` 算成需要重啟 VS Code

**Model API Adapter**:
VansPod 配合 Router 上游模型 API 協定、適配某個 Client Route 請求與回應的方式。每個 Client Route 各自保存選擇，不因其他 Client Route 切換模式、模型或 adapter 而改變。Adapter 是非敏感的個人偏好，在健康 Client Route 為 Native 時也可預先選擇；這只保存偏好，不會切入 Classroom。切回 Native 或清除 Classroom Connection 後仍保留 adapter 偏好，供下次進入 Classroom 時使用。它不同於 Model Switch 的 Classroom／Native 模式選擇。
_Avoid_: Model Switch、模型本身、opencodex 的 adapter 實例

**Copy Classroom API Key**:
已連線的學生將 Classroom API Key 複製到系統剪貼簿的動作；畫面不顯示金鑰全文。
_Avoid_: 從畫面選取金鑰文字、複製 Invite Code、清除連線後仍提供複製

**Clear Classroom Connection**:
學生主動撤去本機的 Classroom Connection，移除憑證與 Class Label，並讓 Model Switch 回到 Native；不刪除其他客戶端的個人設定。
_Avoid_: 僅清除畫面狀態卻保留憑證、刪除其他 provider、刪除 Workspace MCP Config

**Course Install Action**:
老師在 Course Catalog 提供、學生確認後在專案資料夾執行一次的安裝指令，種類為 Skill、套件或 MCP。它必須會自行結束；執行中即為「安裝中」。會持續執行的指令（網站、伺服器、watch）應改以 Lesson Snippet 提供。畫面依 Course Catalog 順序自動編號，與 Lesson Snippet 相同；新增項目應加在最後。已安裝的項目改顯示「重新安裝」。
_Avoid_: 用來啟動長駐網站或服務、把仍在執行的網站稱為安裝中、Environment Install

**Lesson Snippet**:
老師在 Course Catalog 提供、學生自行複製使用的文字片段，畫面稱為「課程片段」。VansPod 只顯示與複製，不執行；課程網站等長駐指令以此提供，由學生在自己的終端機或 Coding Agent 執行與停止。畫面依 Course Catalog 順序自動編號（1、2、3…），讓老師能說「複製 2 號」；新增片段應加在最後，避免既有編號位移。學生複製過的片段會標示為已複製，直到老師修改該片段內容。
_Avoid_: Course Install Action、由 VansPod 在背景啟動課程網站

**Environment Install**:
VansPod 內建、為學生電腦安裝開發工具（VS Code、uv、Git、Node.js、PowerShell 7、GitHub CLI）的安裝流程。它與 Course Install Action 不同，不由 Course Catalog 定義；工具裝在整台電腦而非專案，因此不需要先選 Project Folder。需要用 winget 的工具（Git、Node.js、PowerShell 7、GitHub CLI）在電腦沒有 winget 時，會先自動安裝 winget；失敗才改從官方網站下載。一個工具失敗不影響其他工具繼續安裝。它不是準備開發工具的唯一入口：VansPod 之外另有 Host Setup。
_Avoid_: Course Install Action、課程資源安裝、課前安裝助手、Host Setup

**Host Setup**（畫面：VansPod 使用前準備）:
任何人（老師或學生）在開始使用 VansPod 前，於自己的 Windows 電腦上點兩下執行的環境準備程式。它在 VansPod 之外，先準備 winget，再讓使用者勾選要安裝的工具。工具清單與 Environment Install 相同，再加上 npm 版 VansPod。它對工具狀態的判定就是 Environment Tool Readiness，與 Environment Install 相同。npm 版 VansPod 依賴 Node.js：只有 Node.js 已就緒或這次也要安裝時才能勾選；這次 Node.js 失敗時，VansPod 也記為失敗。裝給使用者的工具（VS Code、uv、npm 版 VansPod）一定裝給登入的使用者自己的 Windows 帳號，即使安裝 Git 等工具時用的是另一個系統管理員帳號。一個工具失敗不影響其他工具繼續安裝。它和 Environment Install 是兩個入口，不互相取代。
_Avoid_: 課前安裝助手、Environment Install、只給老師的安裝程式

**Environment Tool Readiness**:
一個開發工具在使用者電腦上的狀態：「已就緒」表示找得到且通過該工具的驗證（例如 Node.js 必須是 LTS、達到 VansPod 需要的最低版本，而且 npm 可用；GitHub CLI 只驗證指令可用，不驗證 GitHub 登入）；「需要修復」表示找得到但驗證不通過或檢查逾時；「未安裝」表示找不到。需要修復的工具畫面提供「修復」，未安裝的提供「安裝」。Environment Install 與 Host Setup 用同一套判定。
_Avoid_: 只要指令能執行就算已就緒、把需要修復當成未安裝

**Abort Install**:
學生明確確認後，終止仍在執行的安裝及其衍生程序；結果為「已中止」，既不是成功也不是一般失敗。結束 VansPod 時遇到安裝中，須經學生確認中止才繼續結束，不得默默中斷。
_Avoid_: 結束 VansPod 時自動中斷安裝、把已中止視為安裝成功、只停止畫面卻留下背景程序

**課堂重新載入**:
重新向 Router 取得目前 Class Session 的課堂內容（模型、Course Install Action、Lesson Snippet）。VansPod 本身的版本不變。
_Avoid_: 版本更新、把它稱為「更新 VansPod」

### 版本

**版本更新**:
學生按下後，把本機的 VansPod 換成最新發佈版本並重新啟動。只在學生明確按下時發生，從不在背景自動換版；安裝進行中時不可執行。
_Avoid_: 課堂重新載入、自動更新、背景換版、更新到老師指定版本

### Prompt 觀察室

**Prompt 觀察室**:
學生在 VansPod 中查看 Prompt Capture 的學習畫面，用來認識 system prompt、user／assistant 訊息、tool 與 skill 描述如何組成一次模型請求。它只在學生本機，老師與 Router 無法開關或查看。
_Avoid_: 老師監看學生對話、Router 端紀錄、除錯日誌

**Prompt Capture**:
VansPod 送往 Router 的一次模型請求的本機紀錄，畫面稱為「觀察紀錄」，並附上引發它的客戶端原始請求。一次客戶端請求可能產生多筆 Prompt Capture（例如 Web Search 追加）。只記請求、不記回應；只存在當次 VansPod 行程，不含 Classroom API Key 或其他標頭，圖片等二進位內容只留大小。只有在學生開啟錄製期間、Classroom 模式的 Client Route 會產生 Prompt Capture，且每一次請求都會記錄，不論 Prompt 觀察室畫面是否開著；每次啟動 VansPod 時錄製為關閉。
_Avoid_: 模型回應、Native 模式的流量、對話紀錄檔、把一次客戶端請求等同一筆 Prompt Capture

### Discord 與 ACP

**Discord Agent**:
Classroom App 提供的遠端 Coding Agent 操作入口；學生透過自己的 Discord Bot，向本機的 Agent 提交任務。它不是獨立部署的雲端 Agent。
_Avoid_: Discord 上另有一套模型服務、全班共用的 Bot、把 Discord Bot 當成 Agent 本身

**Bot Owner**:
在 Classroom App 中指定的 Discord 使用者，是這台電腦 Discord Agent 的管理者與 ACP 權限批准者。Public 模式允許其他人發送任務，但不改變 Bot Owner 的批准權。
_Avoid_: Discord Server Owner、頻道管理員、Bot Token 的持有者自動等於 Owner

**Access Mode**:
Discord Agent 接受任務的存取範圍：Private 僅接受 Bot Owner 的指令，Public 接受指定頻道內其他使用者的指令。它不等於 Coding Agent 自身的工具執行權限。
_Avoid_: Agent 的 sandbox mode、模型權限、單靠頻道存在就表示有權批准工具

**Default Agent**:
學生在 Classroom App 選定、建立新 Discord Thread 時使用的 Coding Agent 類型；不會覆蓋既有 Thread 已綁定的 Agent。
_Avoid_: Model Switch、每次送訊息都重新選 Agent、全域強制切換既有 Thread

**Thread Binding**:
一個 Discord Thread 與其 Coding Agent 類型、Project Folder 及可恢復 ACP Session 的關聯。這個關聯可跨 App 重啟保留，但封存或刪除 Thread 後不再保留。
_Avoid_: 一則 Discord 訊息對應一個 Agent、所有 Thread 共用同一個 Session

**Thread Agent Session**:
一個 Discord Thread 內持續接收任務、供參與者共用的 Agent 對話上下文。重建 Session 不會重建或清除 Discord 歷史訊息，也不會清空 Project Folder。
_Avoid_: Discord Thread 本身、Discord 聊天紀錄、獨立的每人 Session

**Agent Task**:
Discord 使用者交給 Thread Agent Session 的單次工作請求；具有可追蹤的排隊、執行與結束狀態。同一 Thread 的任務依序處理。
_Avoid_: 將一整個 Thread 稱為單一 Task、把 Discord 訊息送達等同執行完成

**Task Queue**:
已被 Discord Agent 接受、尚未開始執行的 Agent Task 集合。它與正在執行的任務不同，取消或中斷的任務不會自動重新排隊。
_Avoid_: Discord 離線期間所有歷史訊息、已執行中的 ACP Prompt

**ACP Approval**:
Thread Agent Session 經由 Coding Agent 權限機制提出、等待 Bot Owner 允許或拒絕的一次工具操作請求。它不同於 Access Mode 對「誰可以送任務」的判斷。
_Avoid_: Public 使用者可批准、永久信任同類操作、Agent 原本自動允許的動作也一定會提出批准

### Remote Agent 本機工具

**Remote Agent**（畫面：遠端 Agent）:
任何透過 vans-mcp-server 在學生電腦上呼叫 Local Tool 的 Agent，不限哪一個產品。VansPod 分不出是哪一個 Remote Agent 呼叫的。
_Avoid_: Agent Builder（只是其中一種產品）、本機 Coding Agent、Discord Agent

**Local Tool**（本機工具）:
Remote Agent 透過 vans-mcp-server，在學生自己的電腦上呼叫的一個工具：`local_status`、`list_files`、`read_file`、`write_file`、`bash`、`save_image`、`list_my_tools` 或 `use_my_tool`。Remote Agent 不直接呼叫 `save_image`：它呼叫 vans-mcp-server 的 `generate_image` 並要求存到電腦，vans-mcp-server 再把圖片交給 `save_image`，存進 Project Folder 的 `images/`。`list_my_tools` 和 `use_my_tool` 由 VansPod 轉給 Project Folder 裡的 VCStage，其他的 Local Tool 由 VansPod 執行。Local Tool 以 Project Folder 為起點，但可以使用這台電腦上任何位置的檔案。它不是 Discord Agent 的 ACP 工具，也不交給本機 Coding Agent 代做。沒選 Project Folder 時，`local_status` 照常回答，但 `project_folder` 是 null，並附上一段說明；其他 Local Tool 都拒絕。`list_files`、`read_file` 不讀 Secret File。
_Avoid_: 把本機 Coding Agent 當成 Local Tool、ACP 工具、在 vans-mcp-server 主機上執行、Tunnel、不經確認讀取機密檔案、只能用 Project Folder 裡的檔案

**我的工具**（My Tool）:
學生在自己的 VCStage 專案裡做的一個工具，例如「登記點心」。VCStage 執行它，VansPod 只轉送。Remote Agent 用 `list_my_tools` 看有哪些，用 `use_my_tool` 使用其中一個。它也可以直接出現在 vans-mcp-server 的工具清單上（那裡叫 Listed My Tool）。Remote Agent 直接呼叫它時，VansPod 收到的仍然是 `use_my_tool`。
_Avoid_: Local Tool（那是 VansPod 的工具）、由 VansPod 執行、Course Install Action

**Local Tool Access**（畫面：允許 Agent 使用這台電腦）:
學生在 VansPod 打開、允許 Remote Agent 使用這台電腦的開關。只有學生能開，老師沒有對應的開關；每次啟動 VansPod 都是關閉。關閉時，這台電腦不接受任何 Local Tool。學生可以在「遠端 Agent」頁面或系統匣圖示的右鍵選單切換；打開時，系統匣圖示會換成另一個樣子。
_Avoid_: 老師開關、跨啟動記住開啟、把它當成 Access Mode、桌面上的常駐圖示

**Device**（電腦）:
一台打開 Local Tool Access 的 VansPod，以電腦名稱識別。同一位學生在同一個 Class Session 可以同時有多台 Device；Agent 有兩台以上可用時要指定是哪一台。Device 只屬於它的 Classroom API Key 所屬的學生與 Class Session，不跨 Class Session 配對。
_Avoid_: 以 Classroom API Key 字串配對、跨 Class Session 配對、後連上的取代先連上的

**Local Tool Approval**:
學生對一次會改變電腦、使用「我的工具」，或讀取 Project Folder 以外位置的 Local Tool 呼叫所做的允許或拒絕：`write_file`、`bash`、`save_image`、`use_my_tool`，以及讀取 Project Folder 以外的 `list_files`、`read_file`。只在被指定的那台 Device 上決定，可以在 Approval Popup 或 VansPod 頁面按，先按的生效。學生逐筆允許一次或拒絕；只有在 Auto Approval 期間，VansPod 才代替學生允許。它有時間上限，從它顯示給學生時開始計算，時間到就視為拒絕；這點與 ACP Approval 不同。
_Avoid_: ACP Approval、這次對話都允許、沒有逾時

**Auto Approval**（畫面：自動允許）:
學生打開後，VansPod 在一段時間內代替學生允許 Local Tool Approval 的狀態。它屬於一台 Device，對所有 Remote Agent 都有效。它包含 `bash`、`write_file`、`save_image`、`use_my_tool`，以及 `list_files`、`read_file` 讀取 Project Folder 以外的位置。時間到、學生停止、關閉 Local Tool Access 或重新啟動 VansPod，它就結束。每次打開前，學生要先看一段提醒並按確定。
_Avoid_: 永久信任、跨啟動記住、只允許其中一種工具、依 Remote Agent 分開允許

**Secret File**（機密檔案）:
存放金鑰、密碼、token 或登入資料、Local Tool 不經學生確認就不能碰的檔案。它可以是單一檔案，例如 `.env`、`.dev.vars`、私密金鑰、`.git-credentials`；也可以是一個整個算機密的資料夾裡的任何檔案，例如 `~/.ssh/`、GitHub CLI 的設定資料夾、Chrome 與 Edge 的使用者資料夾、VansPod 自己的資料夾。這些資料夾是這台電腦上的真正位置，在家目錄、`APPDATA` 或 `LOCALAPPDATA` 下。別的位置裡同名的資料夾是一般資料夾。`list_files`、`read_file` 不讀它；`write_file` 寫它，或 `bash` 指令提到它，都是 Auto Approval Exception。VansPod 裡只有這一個「機密檔案」的定義。
_Avoid_: 每個工具各自一份機密檔案清單、把所有設定檔都當成機密檔案、另外一個「機密資料夾」的詞

**Auto Approval Exception**（自動允許期間仍要確認）:
Auto Approval 期間仍要學生逐筆確認的 Local Tool 呼叫：碰到 Secret File 的 `bash` 指令或 `write_file`，以及刪除 Project Folder 以外檔案的 `bash` 指令。學生允許或拒絕它，Auto Approval 都繼續。它只擋住明顯的情況，不是完整的保護。
_Avoid_: 擋下所有把資料送出去的指令、擋下 `git push`、遇到例外就結束 Auto Approval

**Approval Popup**（確認面板）:
有 Local Tool Approval 等待學生決定時，從系統匣圖示上方自動彈出的小面板，顯示要做的事、哪一台 Device、哪個資料夾與剩下的時間；位置在 Project Folder 以外時，標上「專案資料夾外」。`write_file` 寫 Secret File 時，它只顯示路徑和「這是機密檔案，不顯示內容」。它提供允許、拒絕與打開 Auto Approval。它一次只顯示一筆，其他的排隊並顯示數量。它不搶走鍵盤輸入，也沒有預設按鈕，只能用滑鼠決定。Auto Approval 期間，只有 Auto Approval Exception 會讓它彈出。沒有等待中的確認時，它就收起來，不留在桌面或工作列。
_Avoid_: Windows 通知按鈕、桌面上的法鬥超人、一次列出多筆、按 Enter 就允許

**Remote Agent Log**（畫面：遠端 Agent 紀錄）:
這次執行的 VansPod 裡，Remote Agent 呼叫過的每一個 Local Tool，包含輸入、Agent 收到的結果，以及它的確認方式：不需確認、學生允許、學生拒絕、時間到或 Auto Approval 允許。VansPod 拒絕的呼叫也記下來，例如還沒選 Project Folder。vans-mcp-server 自己讀「我的工具」清單時，不是 Remote Agent 的呼叫，所以不記。Remote Agent 在等待確認時取消的呼叫，或因為學生在 VCStage 按「停止」而收起確認的呼叫，記為「Agent 取消了」，不記為 VansPod 拒絕。`save_image` 只記下存檔的位置，圖片從磁碟讀取。`write_file` 寫 Secret File 時，不記新舊內容。`bash` 指令提到 Secret File，或輸出裡有私密金鑰時，記下指令和結束代碼，不記輸出。`use_my_tool` 的結果裡有私密金鑰時，不記結果。還在執行的 `bash` 指令有停止按鈕。它只存在這次執行的 VansPod，關掉或重新啟動 VansPod 就沒有了。
_Avoid_: Command Log（只記 `bash` 的舊範圍）、存到磁碟的紀錄、老師或 Router 看得到的紀錄、Prompt Capture
