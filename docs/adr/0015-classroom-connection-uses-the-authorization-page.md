# 課堂連線改走 Authorization Page

狀態：已採用。修改 ADR 0013。參考 `vans_coding_router` ADR 0100。scope 由 `vans_coding_router` ADR 0109 改成 `openid student key`（VC-177）。

VansPod 原本自己收邀請碼和暱稱，再呼叫 `/extension/sessions/nickname-redeem`，所以只能用 Nickname Redeem。現在連線畫面只有一顆「連線」按鈕。按下後，VansPod 以 public OAuth Client `vanspod` 打開 Router 的 Authorization Page，使用 PKCE 和 `openid classroom` scope。學生在那裡輸入邀請碼，再選 Nickname Redeem 或 Google。回程網址是 `http://127.0.0.1:{port}/oauth/callback`，Router 對 loopback 網址不比對 port。

## 決定

- 等待登入時，學生可以取消。10 分鐘沒完成就回到未連線。學生在 Authorization Page 取消或被拒絕時，畫面顯示「連線已取消」。
- VansPod 用授權碼換到 Classroom API Key 和 Student ID Token。它在當下讀出 Display Name、班級名稱、Class Session 和登入方式，存起來用於顯示。它不存 Student ID Token 本身，也不存 refresh token。
- VansPod 不驗證 Student ID Token 的簽名。它是 VansPod 自己用 HTTPS 直接向 Router 拿的，而且只用來顯示。如果之後 VansPod 用它決定權限、轉交給別的服務，或從 HTTPS 以外的地方拿到它，就要改成驗證。
- 不轉換舊的連線資料。目前沒有學生安裝過會存舊資料的版本。

## 結果

- ADR 0013 的規則改成：學生在 VansPod 和 Remote Agent 的 MCP 授權頁面，要用同一種方式、同一個身分登入。暱稱學生要輸入一模一樣的暱稱；Google 學生要用同一個 Google 帳號。Router 不會把暱稱身分和 Google 身分合併。
- VansPod 依登入方式提示學生：暱稱學生看到「請選暱稱，輸入 X」，Google 學生看到「請選 Google，用同一個帳號登入」。
