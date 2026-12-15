import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, test } from "vitest"

const probe = String.raw`
using System;
using System.Text;
class Probe {
    static void Name(string path, bool canonicalVerified = true, bool configYamlAbsent = true,
        bool linkFree = true, bool quarantineExcluded = true) {
        try {
            var name = new SharedConfigMutexName(path, canonicalVerified, configYamlAbsent,
                linkFree, quarantineExcluded);
            Console.WriteLine(name.ListingName);
            Console.WriteLine(name.GlobalName);
        } catch (ArgumentException) {
            Console.WriteLine("rejected");
        }
    }

    static void Main(string[] args) {
        if (args[0] == "hash") {
            var bytes = Encoding.UTF8.GetBytes(args[1]);
            foreach (ulong seed in new ulong[] { 0, 0x4f4d502d4c4f434b, 0x50492d46494c454c })
                Console.WriteLine(SharedConfigMutexName.Xxh64(bytes, seed).ToString("x16"));
        } else if (args[0] == "unverified") {
            Name(args[1], canonicalVerified: false);
            Name(args[1], configYamlAbsent: false);
            Name(args[1], linkFree: false);
            Name(args[1], quarantineExcluded: false);
        } else if (args[0] == "malformed") {
            // These cannot travel unchanged through argv.
            Name(null);
            Name("C:\\bad\0\\config.yml");
            Name("C:\\bad\ud800\\config.yml");
            Name("C:\\bad\udfff\\config.yml");
        } else {
            for (int i = 1; i < args.Length; i++) Name(args[i]);
        }
    }
}`

describe.runIf(process.platform === "win32")("R11-AC7 Windows 전역 설정 잠금 이름", () => {
  let run: (...args: string[]) => string[]

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "mutex-vectors-"))
    const cleanup = () => rmSync(dir, { recursive: true, force: true })
    try {
      const SystemRoot = String(process.env.SystemRoot)
      const options = {
        cwd: dir,
        env: { SystemRoot, TEMP: dir, TMP: dir },
        windowsHide: true,
        timeout: 10_000,
      }
      const exe = join(dir, "Probe.exe")
      writeFileSync(join(dir, "Probe.cs"), probe)
      execFileSync(
        join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        [
          "/nologo",
          "/noconfig",
          "/platform:x64",
          "/reference:System.dll",
          "/warnaserror+",
          `/out:${exe}`,
          "Probe.cs",
          join(import.meta.dirname, "SharedConfigMutexName.cs"),
        ],
        { ...options, stdio: "inherit" },
      )
      run = (...args) => execFileSync(exe, args, options).toString().trimEnd().split(/\r?\n/)
      return cleanup
    } catch (error) {
      cleanup()
      throw error
    }
  })

  // XXH64 known answers and Bun 1.4.5: Bun.hash.xxHash64(UTF-8 bytes, bigint seed).
  test.each([
    ["", "ef46db3751d8e999", "dd4458733774f8b0", "2ff557a2e70c6e06"],
    ["abc", "44bc2cf5ad770999", "c0151025cd8a94a4", "13c147b69cf27e28"],
    ["123456789", "8cb841db40e6ae83", "38257bfa063203c8", "8a61ec29711bccc9"],
    ["a".repeat(1024), "066388ec456b9809", "065e709a05a3f3a6", "15115d9dfe02db50"],
  ])("XXH64 시드 0과 두 OMP 시드의 고정 벡터 (%#)", (input, zero, high, low) => {
    expect(run("hash", input)).toEqual([zero, high, low])
  })

  // Same independent reference on the full C:\<folder>\config.yml.lock byte string.
  test.each([
    ["Lab", "f9805c61d03f1e47453cae884c62f87e"],
    ["lab", "660698b9d5549eff05923ef159a11a10"],
    ["lab-56", "0f2b15ad5b19445e0c4f202fb85e40f1"],
    ["한글", "3fb7e9a521f2cd4d35b38f01c380124f"],
    ["연구 𐐷", "d6330c6de62cdb1017580dca2afe8251"],
    ["Lab (A+B)!'s_#1,&@=;[]", "3ea4f838304f8fa28d5e10ee7a004baf"],
    ["123456789012", "2e40096b632a569998c0e890e68f3635"],
    ["1234567890123", "ade2dded53b409aa1121b27113e08be7"],
    ["12345678901234", "6363c4395e86c3603c69583e7e3e0cb2"],
    [`대조 ${"ABC한글0123".repeat(12)}`, "32bb655335fcddb019c41c63fb3ab3fc"],
  ])("확인한 경로를 UTF-8로 보존해 목록과 전역 이름을 계산한다 (%#)", (folder, digest) => {
    const listing = `omp-file-lock-${digest}`
    expect(run("name", `C:\\${folder}\\config.yml`)).toEqual([listing, `Global\\${listing}`])
  })

  test("경로 확인·config.yaml 부재·링크 배제·격리 배제 중 하나라도 미확인이면 거절한다", () => {
    expect(run("unverified", "C:\\Lab\\config.yml")).toEqual(Array(4).fill("rejected"))
  })

  test("null·NUL·짝이 없는 상위 또는 하위 서로게이트를 거절한다", () => {
    expect(run("malformed")).toEqual(Array(4).fill("rejected"))
  })

  test("모호한 경로를 고쳐 쓰거나 다른 설정 파일의 잠금 이름을 내지 않는다", () => {
    const invalid = [
      "",
      "config.yml",
      "C:config.yml",
      "\\Lab\\config.yml",
      "\\\\server\\share\\config.yml",
      "\\\\?\\C:\\Lab\\config.yml",
      "\\\\.\\C:\\Lab\\config.yml",
      "c:\\Lab\\config.yml",
      "C:/Lab/config.yml",
      "C:\\Lab\\config.yaml",
      "C:\\Lab\\Config.yml",
      "C:\\Lab\\config.yml.lock",
      "C:\\Lab\\config.yml\\",
      "C:\\Lab\\config.yml:stream",
      ...[
        "",
        ".",
        "..",
        "Lab.",
        "Lab ",
        "LABORA~1",
        "Lab:ads",
        "Lab/dir",
        "Lab?",
        "Lab\t",
        "Nul",
        "con.txt",
        "aux .txt",
        "LPT1",
        "COM²",
        "CONOUT$",
        "x".repeat(256),
      ].map((dir) => `C:\\${dir}\\config.yml`),
    ]
    expect(run("name", ...invalid)).toEqual(invalid.map(() => "rejected"))
  })
})
