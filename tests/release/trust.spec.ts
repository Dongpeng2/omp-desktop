import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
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
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr target, int msg, int param, string text);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr target, int msg, int param, int data);
}'
$main=[IntPtr][int64]$env:APP_WINDOW
$owner=$A::FromHandle($main).Current.ProcessId
function ByName($name){ New-Object System.Windows.Automation.PropertyCondition($A::NameProperty,$name) }
function ById($id){ New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty,$id) }
function Click($button){
  $h=[IntPtr]$button.Current.NativeWindowHandle
  if (!$h -or $button.Current.ProcessId -ne $owner -or ![Dialog]::PostMessage($h,245,0,0)) {throw 'Native button unavailable'}
}
function FindDialog($control) {
  $dismissed=$false
  $deadline=[DateTime]::UtcNow.AddSeconds(12)
  do {
    $handle=[Dialog]::GetLastActivePopup($main)
    if ($handle -ne $main -and $handle -ne [IntPtr]::Zero) {
      $w=$A::FromHandle($handle)
      if ($w.Current.ClassName -eq '#32770' -and $w.Current.ProcessId -eq $owner) {
        if ($w.FindFirst($desc,$control)) {return $w}
        if (!$dismissed -and $w.Current.Name -in @('위치를 사용할 수 없습니다.','Location is not available')) {
          Click ($w.FindFirst($desc,(ById 'CommandButton_1')))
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
[void][Dialog]::SendMessage([IntPtr]$field.Current.NativeWindowHandle,12,0,$env:TRIAL_ROOT)
Click ($picker.FindAll($desc,(ById '1')) | Where-Object { $_.Current.ClassName -eq 'Button' })
$confirm=FindDialog (ByName $env:ACCEPT_LABEL)
$labels=$confirm.FindAll($desc,[System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }
$text=$labels -join ' '
if (!$text.Contains($env:TRIAL_ROOT) -or !$text.Contains('MCP')) {throw 'Unverified target or missing risk notice'}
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
  for (const allow of [false, true]) {
    const env = {
      SystemRoot: process.env.SystemRoot,
      APP_WINDOW: `${handle}`,
      TRIAL_ROOT: workspace,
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
