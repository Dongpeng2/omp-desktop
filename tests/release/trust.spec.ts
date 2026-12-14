import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import { promptPath } from "../../src/main/prompt-path"
import { expect, test } from "../omp/environment"

// Electron 런처가 아니라 앱 창의 실제 소유 팝업만 조작한다.
const choose = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$A=[System.Windows.Automation.AutomationElement]
$desc=[System.Windows.Automation.TreeScope]::Descendants
Add-Type 'using System; using System.Runtime.InteropServices;
public static class Dialog {
  [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, int flags);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr target, int msg, int param, string text);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr target, int msg, int param, System.Text.StringBuilder text);
  public static string ReadText(IntPtr edit) {
    var text = new System.Text.StringBuilder(32768);
    SendMessage(edit,13,text.Capacity,text);
    return text.ToString();
  }
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr target, int msg, int param, int data);
}'
$main=[IntPtr][int64]$env:APP_WINDOW
$owner=$A::FromHandle($main).Current.ProcessId
function ByName($name){ New-Object System.Windows.Automation.PropertyCondition($A::NameProperty,$name) }
function ById($id){ New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty,$id) }
function Click($button){
  if (!$button -or !$button.Current.IsEnabled -or $button.Current.ProcessId -ne $owner) {throw 'Native button unavailable'}
  $h=[IntPtr]$button.Current.NativeWindowHandle
  if (!$h -or [Dialog]::GetAncestor($h,3) -ne $main -or ![Dialog]::PostMessage($h,245,0,0)) {throw 'Unexpected owner or failed click'}
}
function FindDialog($control) {
  $dismissed=$false
  $deadline=[DateTime]::UtcNow.AddSeconds(12)
  do {
    $handle=[Dialog]::GetLastActivePopup($main)
    if ($handle -ne $main -and [Dialog]::IsWindowVisible($handle) -and [Dialog]::GetAncestor($handle,3) -eq $main) {
      $w=$A::FromHandle($handle)
      if ($w.Current.ClassName -eq '#32770' -and $w.Current.ProcessId -eq $owner) {
        if ([Dialog]::IsWindowEnabled($handle) -and $w.FindFirst($desc,$control)) {return $w}
        if (!$dismissed -and $w.Current.Name -in @('위치를 사용할 수 없습니다.','Location is not available')) {
          if (![Dialog]::PostMessage($handle,16,0,0)) {throw 'Location warning not dismissible'}
          $dismissed=$true
        }
      }
    }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "Native dialog control not found: $($control.Value)"
}
$picker=FindDialog (ById '1152')
$field=$picker.FindFirst($desc,(ById '1152'))
$edit=[IntPtr]$field.Current.NativeWindowHandle
if (!$edit -or [Dialog]::GetAncestor($edit,3) -ne $main) {throw 'Unexpected folder field'}
if (![Dialog]::SendMessage($edit,12,0,$env:TRIAL_ROOT)) {throw 'Cannot enter trial path'}
$deadline=[DateTime]::UtcNow.AddSeconds(5)
do {
  $select=$picker.FindAll($desc,(ById '1')) | Where-Object { $_.Current.ClassName -eq 'Button' -and $_.Current.IsEnabled }
  if ($select) {break}
  Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)
if (@($select).Count -ne 1 -or $field.Current.ProcessId -ne $owner -or
    [Dialog]::ReadText($edit) -cne $env:TRIAL_ROOT) {
  throw 'Unconfirmed folder selection'
}
Click $select
$confirm=FindDialog (ByName $env:ACCEPT_LABEL)
$labels=$confirm.FindAll($desc,[System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }
$text=$labels -join ' '
$nativeField=$env:PROJECT_FIELD.Replace([string][char]10,[Environment]::NewLine)
if ((!$text.Contains($env:PROJECT_FIELD) -and !$text.Contains($nativeField)) -or !$text.Contains('MCP')) {throw 'Unverified target or missing risk notice'}
$choice=if ($env:APPROVE -eq 'yes'){$env:ACCEPT_LABEL}else{$env:CANCEL_LABEL}
Click ($confirm.FindFirst($desc,(ByName $choice)))
'owner+path+warning verified'
`

test("AT02 실제 Windows 폴더·신뢰 대화상자에서 취소한 다음 같은 대상을 승인한다", async ({
  launch,
  workspace,
}) => {
  const app = await launch()
  const page = await app.firstWindow()
  const handle = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.getNativeWindowHandle().readUInt32LE(),
  )
  expect(handle).toBeTruthy()
  const shown = promptPath(workspace)
  expect(shown.replaceAll("\n", "")).toBe(workspace)
  for (const allow of [false, true]) {
    const env = {
      SystemRoot: process.env.SystemRoot,
      APP_WINDOW: `${handle}`,
      TRIAL_ROOT: workspace,
      PROJECT_FIELD: `프로젝트 경로:\n${shown}\n\n`,
      ACCEPT_LABEL: "폴더 신뢰",
      CANCEL_LABEL: "취소",
      APPROVE: allow ? "yes" : "no",
    }
    const [, result] = await Promise.all([
      page.getByRole("button", { name: "폴더 열기", exact: true }).click(),
      promisify(execFile)(
        join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        ["-NoProfile", "-NonInteractive", "-Command", choose],
        { env, windowsHide: true, timeout: 30_000 },
      ),
    ])
    expect(result.stdout).toContain("owner+path+warning verified")
    const item = page.getByRole("navigation").getByText("workspace", { exact: true })
    if (allow) await expect(item).toBeVisible()
    else await expect(item).toBeHidden()
  }
})
