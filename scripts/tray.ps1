param(
  [Parameter(Mandatory = $true)]
  [string]$Url,
  [Parameter(Mandatory = $true)][string]$IconPath,
  [Parameter(Mandatory = $true)][string]$StateFile,
  # 法鬥超人：Local Tool Access 打開時的系統匣圖示，也放在 Approval Popup 上。
  [string]$MascotPath
)

# VansPod 用這個程序的 stdin 與 stdout 和系統匣溝通（src/trayChannel.ts）：每行一個 JSON。
# 只有 VansPod 自己啟動的這個程序拿得到這兩條管線，所以只有它能從頁面以外決定 Local Tool Approval。

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace VansPodTray {
  // 確認面板：不搶鍵盤（顯示與點擊都不會成為前景視窗）、不在工作列、永遠在最上層。
  public class PopupForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get {
        CreateParams p = base.CreateParams;
        p.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST
        return p;
      }
    }
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x21) { m.Result = (IntPtr)3; return; } // WM_MOUSEACTIVATE -> MA_NOACTIVATE
      base.WndProc(ref m);
    }
  }

  // 拿不到焦點的按鈕：只能用滑鼠按，Enter 與空白鍵都不會按到它。
  public class MouseOnlyButton : Button {
    public MouseOnlyButton() { SetStyle(ControlStyles.Selectable, false); TabStop = false; }
    protected override bool ShowFocusCues { get { return false; } }
  }

  public static class TrayPlace {
    [StructLayout(LayoutKind.Sequential)]
    struct NOTIFYICONIDENTIFIER { public uint cbSize; public IntPtr hWnd; public uint uID; public Guid guidItem; }
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("shell32.dll")]
    static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER identifier, out RECT iconLocation);

    // 系統匣圖示在螢幕上的位置；拿不到時是 Rectangle.Empty。
    public static Rectangle IconBounds(NotifyIcon icon) {
      try {
        FieldInfo windowField = typeof(NotifyIcon).GetField("window", BindingFlags.NonPublic | BindingFlags.Instance);
        FieldInfo idField = typeof(NotifyIcon).GetField("id", BindingFlags.NonPublic | BindingFlags.Instance);
        NativeWindow window = (NativeWindow)windowField.GetValue(icon);
        NOTIFYICONIDENTIFIER identifier = new NOTIFYICONIDENTIFIER();
        identifier.cbSize = (uint)Marshal.SizeOf(typeof(NOTIFYICONIDENTIFIER));
        identifier.hWnd = window.Handle;
        identifier.uID = (uint)(int)idField.GetValue(icon);
        RECT r;
        if (Shell_NotifyIconGetRect(ref identifier, out r) != 0) return Rectangle.Empty;
        return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
      } catch { return Rectangle.Empty; }
    }

    // 面板放在系統匣圖示上方（工作列在上方時放下方），不超出工作區。
    public static Point PopupLocation(Rectangle icon, Size popup) {
      Screen screen = icon.IsEmpty ? Screen.PrimaryScreen : Screen.FromRectangle(icon);
      Rectangle area = screen.WorkingArea;
      Rectangle bounds = screen.Bounds;
      const int gap = 12;
      bool taskbarTop = area.Top > bounds.Top;
      bool taskbarLeft = area.Left > bounds.Left;
      int x = taskbarLeft ? area.Left + gap : area.Right - popup.Width - gap;
      int y = taskbarTop ? area.Top + gap : area.Bottom - popup.Height - gap;
      if (!icon.IsEmpty && area.IntersectsWith(Rectangle.Inflate(icon, 64, 64))) {
        int center = icon.Left + icon.Width / 2;
        if (center >= area.Left && center <= area.Right) x = center - popup.Width / 2;
      }
      x = Math.Max(area.Left + gap, Math.Min(x, area.Right - popup.Width - gap));
      y = Math.Max(area.Top + gap, Math.Min(y, area.Bottom - popup.Height - gap));
      return new Point(x, y);
    }
  }
}
'@

$script:OpenUrl = $Url
$openPage = { Start-Process $script:OpenUrl }.GetNewClosure()

# ---- 和 VansPod 的管線 ----
$utf8 = New-Object System.Text.UTF8Encoding $false
$script:reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$script:writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$script:writer.AutoFlush = $true
function Send-ToVansPod($message) {
  try { $script:writer.WriteLine(($message | ConvertTo-Json -Compress)) } catch { }
}

# ---- 系統匣圖示 ----
$offIcon = New-Object System.Drawing.Icon($IconPath)
$script:mascot = $null
$onIcon = $null
$size = [System.Windows.Forms.SystemInformation]::SmallIconSize
if ($MascotPath -and (Test-Path -LiteralPath $MascotPath)) {
  try {
    $script:mascot = [System.Drawing.Image]::FromFile($MascotPath)
    $small = New-Object System.Drawing.Bitmap($script:mascot, $size.Width, $size.Height)
    $onIcon = [System.Drawing.Icon]::FromHandle($small.GetHicon())
  } catch { $onIcon = $null }
}
# Without the mascot, the "on" icon is the VansPod icon with a green dot, so "on" still looks different.
if (-not $onIcon) {
  try {
    $marked = New-Object System.Drawing.Bitmap($size.Width, $size.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($marked)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.DrawIcon($offIcon, (New-Object System.Drawing.Rectangle(0, 0, $size.Width, $size.Height)))
    $dot = [Math]::Max(6, [int]($size.Width / 2))
    $x = $size.Width - $dot
    $y = $size.Height - $dot
    $graphics.FillEllipse([System.Drawing.Brushes]::White, $x, $y, $dot, $dot)
    $graphics.FillEllipse([System.Drawing.Brushes]::LimeGreen, $x + 1, $y + 1, $dot - 2, $dot - 2)
    $graphics.Dispose()
    $onIcon = [System.Drawing.Icon]::FromHandle($marked.GetHicon())
  } catch { $onIcon = [System.Drawing.SystemIcons]::Shield }
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $offIcon
$notify.Text = "VansPod"
$notify.Visible = $true
$notify.add_MouseClick({ if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) { & $openPage } }.GetNewClosure())

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add("開啟 VansPod")
$open.add_Click($openPage)
$script:accessItem = New-Object System.Windows.Forms.ToolStripMenuItem("讓 Agent Builder 使用這台電腦")
$script:accessItem.add_Click({ Send-ToVansPod @{ type = 'access'; on = (-not $script:access) } })
[void]$menu.Items.Add($script:accessItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$stop = $menu.Items.Add("結束 VansPod")
$stop.add_Click({
  try {
    $state = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $headers = @{Authorization = 'Bearer ' + $state.token}
    $result = Invoke-RestMethod -Uri ($state.origin + '/_vanspod/stop') -Method Post -Headers $headers -ContentType 'application/json' -Body '{}' -TimeoutSec 20
    if ($result.confirmation) {
      $answer = [System.Windows.Forms.MessageBox]::Show($result.message, 'VansPod', [System.Windows.Forms.MessageBoxButtons]::YesNo)
      if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) { $result = Invoke-RestMethod -Uri ($state.origin + '/_vanspod/stop') -Method Post -Headers $headers -ContentType 'application/json' -Body '{"confirmed":true}' -TimeoutSec 20 }
    }
    if (-not $result.ok -and -not $result.confirmation) { [System.Windows.Forms.MessageBox]::Show($result.message, 'VansPod') | Out-Null }
  } catch { [System.Windows.Forms.MessageBox]::Show('無法結束 VansPod，請開啟畫面後重試。', 'VansPod') | Out-Null }
})
$notify.ContextMenuStrip = $menu

# ---- Approval Popup（確認面板） ----
$font = New-Object System.Drawing.Font("Microsoft JhengHei UI", 9)
$bold = New-Object System.Drawing.Font("Microsoft JhengHei UI", 10, [System.Drawing.FontStyle]::Bold)
$popup = New-Object VansPodTray.PopupForm
$popup.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedSingle
$popup.ControlBox = $false
$popup.Text = ""
$popup.ShowInTaskbar = $false
$popup.TopMost = $true
$popup.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$popup.ClientSize = New-Object System.Drawing.Size(400, 318)
$popup.BackColor = [System.Drawing.Color]::White
$popup.Font = $font
$popup.KeyPreview = $true
$popup.add_KeyDown({ $_.Handled = $true; $_.SuppressKeyPress = $true })

$textLeft = 12
if ($script:mascot) {
  $picture = New-Object System.Windows.Forms.PictureBox
  $picture.Image = $script:mascot
  $picture.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
  $picture.SetBounds(12, 10, 44, 44)
  $popup.Controls.Add($picture)
  $textLeft = 64
}
$heading = New-Object System.Windows.Forms.Label
$heading.Text = "Agent Builder 想要使用這台電腦"
$heading.Font = $bold
$heading.SetBounds($textLeft, 10, (388 - $textLeft), 22)
$popup.Controls.Add($heading)
$script:titleLabel = New-Object System.Windows.Forms.Label
$script:titleLabel.AutoEllipsis = $true
$script:titleLabel.SetBounds($textLeft, 34, (388 - $textLeft), 22)
$popup.Controls.Add($script:titleLabel)
$script:bodyBox = New-Object System.Windows.Forms.TextBox
$script:bodyBox.Multiline = $true
$script:bodyBox.ReadOnly = $true
$script:bodyBox.TabStop = $false
$script:bodyBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$script:bodyBox.Font = New-Object System.Drawing.Font("Consolas", 9)
$script:bodyBox.BackColor = [System.Drawing.Color]::FromArgb(246, 246, 246)
$script:bodyBox.SetBounds(12, 62, 376, 120)
$popup.Controls.Add($script:bodyBox)
$script:whereLabel = New-Object System.Windows.Forms.Label
$script:whereLabel.AutoEllipsis = $true
$script:whereLabel.SetBounds(12, 190, 376, 40)
$popup.Controls.Add($script:whereLabel)
$script:timeLabel = New-Object System.Windows.Forms.Label
$script:timeLabel.SetBounds(12, 234, 376, 20)
$popup.Controls.Add($script:timeLabel)
$script:denyButton = New-Object VansPodTray.MouseOnlyButton
$script:denyButton.Text = "拒絕"
$script:denyButton.SetBounds(176, 266, 100, 36)
$popup.Controls.Add($script:denyButton)
$script:approveButton = New-Object VansPodTray.MouseOnlyButton
$script:approveButton.Text = "允許"
$script:approveButton.Font = $bold
$script:approveButton.SetBounds(288, 266, 100, 36)
$popup.Controls.Add($script:approveButton)
# 沒有預設按鈕：AcceptButton 與 CancelButton 都不設定。

$script:access = $false
$script:shownId = $null
$script:deadline = [DateTime]::MinValue
$script:waiting = 0

function Set-Buttons([bool]$enabled) {
  $script:denyButton.Enabled = $enabled
  $script:approveButton.Enabled = $enabled
}
function Update-Time {
  $left = [Math]::Max(0, [int][Math]::Ceiling(($script:deadline - [DateTime]::UtcNow).TotalSeconds))
  $text = "剩下 {0}:{1:00}" -f [Math]::Floor($left / 60), ($left % 60)
  if ($script:waiting -gt 0) { $text += "　還有 $($script:waiting) 個在排隊" }
  $script:timeLabel.Text = $text
  if ($left -le 0) { Set-Buttons $false }
}
function Send-Decision([string]$decision) {
  if (-not $script:shownId) { return }
  Set-Buttons $false
  Send-ToVansPod @{ type = 'decide'; id = $script:shownId; decision = $decision }
}
$script:approveButton.add_Click({ Send-Decision 'approve' })
$script:denyButton.add_Click({ Send-Decision 'deny' })

function Show-State($state) {
  $script:access = [bool]$state.access
  $script:accessItem.Checked = $script:access
  if ($script:access) { $notify.Icon = $onIcon; $notify.Text = "VansPod：Agent Builder 可以使用這台電腦" }
  else { $notify.Icon = $offIcon; $notify.Text = "VansPod" }
  $approval = $state.approval
  if (-not $approval) {
    $script:shownId = $null
    $popup.Hide()
    return
  }
  $script:waiting = [int]$approval.waiting
  if ($approval.id -ne $script:shownId) {
    $script:shownId = [string]$approval.id
    $script:deadline = [DateTime]::UtcNow.AddSeconds([int]$approval.secondsLeft)
    $script:titleLabel.Text = [string]$approval.title
    $script:bodyBox.Text = ([string]$approval.body) -replace "`r?`n", "`r`n"
    $script:whereLabel.Text = "電腦：$($approval.device)`r`n資料夾：$($approval.folder)"
    Set-Buttons $true
  }
  Update-Time
  if (-not $popup.Visible) {
    $popup.Location = [VansPodTray.TrayPlace]::PopupLocation([VansPodTray.TrayPlace]::IconBounds($notify), $popup.Size)
    $popup.Show()
  }
}

function Receive-Line([string]$line) {
  try { $message = $line | ConvertFrom-Json } catch { return }
  if ($message.type -eq 'state') { Show-State $message }
  elseif ($message.type -eq 'refused') { $notify.ShowBalloonTip(5000, 'VansPod', [string]$message.message, [System.Windows.Forms.ToolTipIcon]::Info) }
}

# 讀取在背景進行；計時器在 UI 執行緒上取出讀到的每一行。VansPod 關掉管線時，系統匣一起結束。
$script:pending = $script:reader.ReadLineAsync()
$pipeTimer = New-Object System.Windows.Forms.Timer
$pipeTimer.Interval = 100
$pipeTimer.add_Tick({
  while ($script:pending -and $script:pending.IsCompleted) {
    $line = $null
    try { $line = $script:pending.Result } catch { }
    if ($null -eq $line) { $script:pending = $null; [System.Windows.Forms.Application]::Exit(); return }
    Receive-Line $line
    $script:pending = $script:reader.ReadLineAsync()
  }
})
$pipeTimer.Start()
$clock = New-Object System.Windows.Forms.Timer
$clock.Interval = 1000
$clock.add_Tick({ if ($script:shownId) { Update-Time } })
$clock.Start()

try { [System.Windows.Forms.Application]::Run() }
finally {
  $pipeTimer.Stop(); $clock.Stop()
  $popup.Dispose()
  $notify.Visible = $false; $notify.Dispose(); $menu.Dispose()
  if ($offIcon) { $offIcon.Dispose() }
  if ($script:mascot) { $script:mascot.Dispose() }
}
