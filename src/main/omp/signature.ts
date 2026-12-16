import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import { DesktopError } from "../ipc"

// 경로는 명령 문자열에 넣지 않는다. 사용자 프로필과 PATH의 명령·모듈도 사용하지 않는다.
const check = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
$s = Get-AuthenticodeSignature -LiteralPath $env:DESKTOP_EXE
# 일반 실행 오류와 서명 조회 결과를 구별한다. 모두 승인하지 않는다.
if ($s.Status -eq 'NotSigned') { exit 23 }
if ($s.Status -ne 'Valid') { exit 24 }
if ($s.SignatureType -ne 'Authenticode' -or
    $s.SignerCertificate.GetNameInfo(0, $false) -cne 'Stencil Labs, Inc.' -or
    $s.SignerCertificate.Subject -cnotmatch '(?:^|, )O="Stencil Labs, Inc\."(?:, |$)') { exit 1 }
$v = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:DESKTOP_EXE)
if ($v.ProductName -cne 'omp' -or $v.OriginalFilename -ine 'omp.exe') { exit 1 }
$v.ProductVersion
`

export async function signedVersion(path: string) {
  const SystemRoot = process.env.SystemRoot
  if (!SystemRoot || !/^[a-z]:\\/i.test(SystemRoot)) throw new DesktopError("unsupported")
  const cwd = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0")
  try {
    const { stdout } = await promisify(execFile)(
      join(cwd, "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", check],
      {
        cwd,
        env: { SystemRoot, PSModulePath: join(cwd, "Modules"), DESKTOP_EXE: path },
        shell: false,
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 16 * 1024,
      },
    )
    return stdout.trim().replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")
  } catch (error) {
    const timeout = error instanceof Error && "killed" in error && error.killed
    throw new DesktopError(timeout ? "timeout" : "unsupported")
  }
}
