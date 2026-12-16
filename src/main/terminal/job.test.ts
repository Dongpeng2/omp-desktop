import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest"

describe.runIf(process.platform === "win32" && process.arch === "x64")("터미널 Job", () => {
  let root: string
  let helper: string
  let env: NodeJS.ProcessEnv
  const children = new Set<ChildProcessWithoutNullStreams>()

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "터미널 Job-"))
    const output = join(root, "native")
    helper = join(output, "terminal-job.exe")
    env = { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root }
    writeFileSync(join(root, "fixture.cjs"), fixture)
    execFileSync(process.execPath, [resolve("scripts/build-terminal-job.mjs"), output], {
      cwd: root,
      env,
      windowsHide: true,
    })
  })

  afterEach(async () => {
    await Promise.all(
      [...children].map(async (child) => {
        const closed = once(child, "close")
        child.kill()
        await closed
      }),
    )
  })

  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))

  function start(file: string, ...args: string[]) {
    const child = spawn(file, args, { cwd: root, env, windowsHide: true })
    children.add(child)
    child.once("close", () => children.delete(child))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const closed = once(child, "close").then(([code]) => code)
    return { child, closed, line: async () => (await lines.next()).value as string | undefined }
  }

  function fileId(file: string) {
    const stat = statSync(file, { bigint: true })
    return `${stat.dev}:${stat.ino}`
  }

  function marker(key: string) {
    return `--omp-terminal-ready=${createHash("sha256").update(key).digest("hex")}`
  }

  // 자손은 대기 신호 이후에만 생성한다. 테스트 자체가 죽어도 독립 프로세스가 남지 않게 한다.
  const fixture = String.raw`
    const { spawn } = require("node:child_process")
    const { createInterface } = require("node:readline")
    const guard = setTimeout(() => process.exit(2), 10000)
    const child = (mode, ...args) => spawn(process.execPath, [__filename, mode, ...args],
      { windowsHide: true, stdio: ["pipe", "inherit", "ignore"] })
    const mode = process.argv[2]
    if (mode === "branch" || mode === "leaf") {
      console.log(mode, process.pid)
      if (mode === "branch") child("leaf")
    } else {
      guard.unref()
      console.log("READY")
      createInterface({ input: process.stdin }).on("line", line => {
        if (line === "tree") return child("branch")
        if (line === "ping") return console.log("pong")
        const { key, marker, helper } = JSON.parse(line)
        if (!marker) {
          const idle = spawn(helper, { windowsHide: true })
          return idle.once("spawn", () => console.log(idle.pid))
        }
        const worker = spawn(process.execPath, [__filename, "worker", marker], { windowsHide: true })
        worker.stdout.once("data", () => {
          if (!helper) {
            console.log(worker.pid)
            return process.stdin.once("end", () => worker.kill())
          }
          const job = spawn(helper, { windowsHide: true })
          job.stdout.once("data", data => {
            console.log(worker.pid, job.pid, data.toString().trim())
            worker.stdin.write("tree\n")
          })
          worker.stdout.pipe(process.stdout)
          job.stdin.write("BIND " + key + " " + process.pid + " " + worker.pid + "\n")
        })
      })
    }
  `

  async function waiting(...args: string[]) {
    const worker = start(process.execPath, "fixture.cjs", "worker", ...args)
    expect(await worker.line()).toBe("READY")
    return worker
  }

  async function bound() {
    const key = randomBytes(32).toString("hex")
    const worker = await waiting(marker(key))
    const job = start(helper)
    job.child.stdin.write(`BIND ${key} ${process.pid} ${worker.child.pid}\n`)
    const proof = await job.line()
    expect(proof).toMatch(/^BOUND [1-9]\d+ [1-9]\d+ \d+:\d+ \d+:\d+$/)
    return { key, worker, job, proof }
  }

  async function observe(key: string, evidence = "0 0 0 0", mode = "OBSERVE", reason = "") {
    let diagnostic = ""
    const probe = start(helper)
    probe.child.stderr.on("data", (part) => {
      diagnostic += part
    })
    probe.child.stdin.end(`${mode} ${key} ${evidence}\n`)
    const result = await probe.line()
    expect(await probe.closed).toBe(0)
    expect(diagnostic).toBe(reason)
    return result
  }

  test("대기 중인 전용 자식을 결합한 뒤에만 소유 증거를 반환하고 닫으면 모두 회수한다", async () => {
    const { job, proof, worker } = await bound()
    expect(proof?.split(" ").slice(3)).toEqual([fileId(helper), fileId(process.execPath)])
    job.child.stdin.end("CLOSE\n")
    expect(await job.line()).toBe("EMPTY")
    expect(await job.closed).toBe(0)
    expect(await worker.closed).not.toBe(2)
  })

  test("재확인 시 생존 Job 또는 생성 시각이 같은 증거만 보류하고 PID 재사용은 구분한다", async () => {
    const { job, proof, worker, key } = await bound()
    const missing = randomBytes(32).toString("hex")
    const [, helperTime, workerTime] = (proof ?? "").split(" ")
    const workerPair = `${worker.child.pid} ${workerTime}`
    const helperPair = `${job.child.pid} ${helperTime}`
    expect(await observe(key)).toBe("HELD")
    expect(await observe(missing, `${workerPair} ${helperPair}`, "SETTLE", "215")).toBe("HELD")
    expect(await observe(missing, `${worker.child.pid} 1 ${helperPair}`, "SETTLE", "225")).toBe(
      "HELD",
    )
    expect(await observe(key, `${worker.child.pid} 1 ${job.child.pid} 1`, "SETTLE", "6")).toBe(
      "HELD",
    )
    expect(await observe(missing, "0 0 0 0", "SETTLE", "1")).toBe("HELD")
    expect(await observe(missing, `${workerPair} 0 0`)).toBe("HELD")
    expect(await observe(missing, `0 0 ${helperPair}`)).toBe("HELD")
    expect(await observe(missing, `${worker.child.pid} 1 ${job.child.pid} 1`)).toBe("EMPTY")
    expect(worker.child.exitCode).toBeNull()
    job.child.stdin.end("CLOSE\n")
    expect(await job.closed).toBe(0)
    await worker.closed
    expect(await observe(key, `${workerPair} ${helperPair}`)).toBe("EMPTY")
  })

  async function reject(key: string, pid: number, parent = process.pid) {
    const job = start(helper)
    job.child.stdin.end(`BIND ${key} ${parent} ${pid}\n`)
    expect(await job.line()).toBeUndefined()
    expect(await job.closed).toBe(1)
  }

  test("다른 대기자·부모·실행 파일·기존 Job으로는 결합하지 않는다", async () => {
    const { key, job } = await bound()
    const fresh = randomBytes(32).toString("hex")
    const other = await waiting(marker(key))
    await reject(fresh, Number(other.child.pid))
    await reject(key, Number(other.child.pid))
    expect(await observe(key)).toBe("HELD")
    job.child.stdin.end("CLOSE\n")
    expect(await job.closed).toBe(0)
    await reject(key, Number(other.child.pid), Number(other.child.pid))
    const duplicate = await waiting(marker(fresh), marker(fresh))
    await reject(fresh, Number(duplicate.child.pid))
    const copy = join(root, "copy.exe")
    copyFileSync(process.execPath, copy)
    const different = start(copy, "fixture.cjs", "worker", marker(fresh))
    expect(await different.line()).toBe("READY")
    await reject(fresh, Number(different.child.pid))
    for (const target of [other, duplicate, different]) {
      target.child.stdin.write("ping\n")
      expect(await target.line()).toBe("pong")
    }
    expect(await observe(fresh)).toBe("EMPTY")
  })

  function alive(pid: number) {
    try {
      return process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
      throw error
    }
  }

  async function tree(line: () => Promise<string | undefined>) {
    const child = (await line())?.split(" ")
    const grandchild = (await line())?.split(" ")
    expect(child?.[0]).toBe("branch")
    expect(grandchild?.[0]).toBe("leaf")
    const pids = [Number(child?.[1]), Number(grandchild?.[1])]
    expect(pids.every(alive)).toBe(true)
    return pids
  }

  test.each(["helper", "worker", "EOF", "CLOSE"])(
    "%s 종료 시 탭의 자식과 손자까지 회수한다",
    async (event) => {
      const { job, worker, key } = await bound()
      worker.child.stdin.write("tree\n")
      const pids = await tree(worker.line)
      if (event === "helper") job.child.kill()
      else if (event === "worker") worker.child.kill()
      else job.child.stdin.end(event === "EOF" ? undefined : "CLOSE\n")
      if (event === "worker" || event === "CLOSE") {
        expect(await job.line()).toBe("EMPTY")
        expect(await job.closed).toBe(0)
      } else expect(await job.closed).not.toBe(0)
      await worker.closed
      await expect.poll(() => pids.some(alive)).toBe(false)
      expect(await observe(key)).toBe("EMPTY")
    },
  )

  test.each([false, true])("실제 부모 강제 종료 시 회수한다 (중첩 Job: %s)", async (nested) => {
    const outer = nested ? await bound() : undefined
    const owner = outer?.worker ?? (await waiting())
    const key = randomBytes(32).toString("hex")
    owner.child.stdin.write(`${JSON.stringify({ key, marker: marker(key), helper })}\n`)
    const [worker, job, response, helperTime, workerTime] = ((await owner.line()) ?? "").split(" ")
    expect(response).toBe("BOUND")
    const pids = [Number(worker), Number(job), ...(await tree(owner.line))]
    owner.child.kill()
    await owner.closed
    await expect.poll(() => pids.some(alive)).toBe(false)
    expect(await observe(key, `${worker} ${workerTime} ${job} ${helperTime}`)).toBe("EMPTY")
    if (outer) expect(await outer.job.closed).toBe(0)
  })

  test("결합 전 부모가 사라지거나 불완전한 요청이 끊어지면 증거 없이 종료한다", async () => {
    const owner = await waiting()
    owner.child.stdin.write(`${JSON.stringify({ helper })}\n`)
    const pid = Number(await owner.line())
    expect(alive(pid)).toBe(true)
    owner.child.kill()
    await owner.closed
    await expect.poll(() => alive(pid)).toBe(false)

    const key = randomBytes(32).toString("hex")
    for (const line of [`BIND ${key} `, `OBSERVE ${key} 0 1 0 0\n`, "X".repeat(161)]) {
      const job = start(helper)
      job.child.stdin.end(line)
      expect(await job.line()).toBeUndefined()
      expect(await job.closed).toBe(1)
    }
    expect(await observe(key)).toBe("EMPTY")
  })

  test("다른 프로세스의 자식은 올바른 표시를 보내도 결합하지 않는다", async () => {
    const owner = await waiting()
    const key = randomBytes(32).toString("hex")
    owner.child.stdin.write(`${JSON.stringify({ marker: marker(key) })}\n`)
    const pid = Number(await owner.line())
    await reject(key, pid)
    expect(alive(pid)).toBe(true)
    owner.child.stdin.end()
    await expect.poll(() => alive(pid)).toBe(false)
  })

  test.each(["job", "process", "transient", "settling"])(
    "종료한 %s의 관찰 핸들만 남았을 때 이름과 점유를 구분한다",
    async (kind) => {
      const source = join(root, "Observe" + kind + ".cs")
      const exe = source.slice(0, -3) + ".exe"
      writeFileSync(
        source,
        String.raw`
      using System;
      using System.Runtime.InteropServices;
      class Observe {
        [DllImport("kernel32",CharSet=CharSet.Unicode)] static extern IntPtr OpenJobObject(int access,bool inherit,string name);
        [DllImport("kernel32")] static extern IntPtr OpenProcess(int access,bool inherit,int pid);
        [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr process,uint timeout);
        [DllImport("kernel32")] static extern bool QueryInformationJobObject(IntPtr job,int kind,[Out] byte[] data,int size,IntPtr length);
        static int Main(){
          string id=Console.ReadLine();
          IntPtr handle=id.Length==64?OpenJobObject(4,false,@"Local\OMPDesktop-Terminal-"+id):OpenProcess(0x101000,false,int.Parse(id));
          if(handle==IntPtr.Zero)return 1;
          Console.WriteLine("READY");
          string action=Console.ReadLine();
          if(action=="exited"){
            if(WaitForSingleObject(handle,0)!=0)return 3;
            Console.WriteLine("SIGNALED");
            Console.ReadLine();
          }else if(action=="drain"){
            var counts=new byte[48];
            while(true){
              if(!QueryInformationJobObject(handle,1,counts,counts.Length,IntPtr.Zero))return 2;
              if(BitConverter.ToUInt32(counts,40)==0)break;
              System.Threading.Thread.Sleep(10);
            }
            Console.WriteLine("DRAINED");
            Console.ReadLine();
          }
          return 0;
        }
      }`,
      )
      const framework = join(String(env.SystemRoot), "Microsoft.NET", "Framework64", "v4.0.30319")
      execFileSync(
        join(framework, "csc.exe"),
        ["/noconfig", "/platform:x64", "/out:" + exe, source],
        { cwd: framework, env, windowsHide: true },
      )
      const { job, proof, worker, key } = await bound()
      const [, helperTime, workerTime] = (proof ?? "").split(" ")
      const pairs = [worker.child.pid, workerTime, job.child.pid, helperTime].join(" ")
      const observer = start(exe)
      observer.child.stdin.write((kind === "process" ? String(worker.child.pid) : key) + "\n")
      expect(await observer.line()).toBe("READY")
      expect(await observe(key, pairs)).toBe("HELD")
      job.child.stdin.end("CLOSE\n")
      if (kind === "transient") {
        observer.child.stdin.write("drain\n")
        expect(await observer.line()).toBe("DRAINED")
        expect(await worker.closed).not.toBe(2)
        expect(await observe(key)).toBe("HELD")
        expect(job.child.exitCode).toBeNull()
        observer.child.stdin.end()
      }
      expect(await job.line()).toBe("EMPTY")
      if (kind === "process") {
        observer.child.stdin.write("exited\n")
        expect(await observer.line()).toBe("SIGNALED")
      }
      expect(await job.closed).toBe(0)
      expect(await worker.closed).not.toBe(2)
      if (kind === "settling") {
        expect(await observe(key, pairs)).toBe("HELD")
        const settling = observe(key, pairs, "SETTLE")
        expect(await observe(key, pairs)).toBe("HELD")
        observer.child.stdin.end()
        expect(await settling).toBe("EMPTY")
      } else if (kind !== "transient") {
        expect(await observe(key, pairs)).toBe(kind === "job" ? "HELD" : "EMPTY")
        if (kind === "job") expect(await observe(key, pairs, "SETTLE", "7")).toBe("HELD")
        observer.child.stdin.end()
      }
      expect(await observer.closed).toBe(0)
      expect(await observe(key, pairs)).toBe("EMPTY")
    },
    20000,
  )
  test("상위 Job 안의 대기자에 SET_QUOTA 권한이 없으면 중첩 결합을 거절한다", async () => {
    // 이 시험 전용 자식만 자신의 ACL에서 SET_QUOTA를 거절한다.
    const source = join(root, "Restricted.cs")
    const exe = join(root, "Restricted.exe")
    writeFileSync(
      source,
      `using System;
       using System.Diagnostics;
       using System.Runtime.InteropServices;
       using System.Security.AccessControl;
       using System.Security.Principal;
       class Restricted {
         [DllImport("kernel32")] static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
         [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
         [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
         [DllImport("advapi32")] static extern bool SetKernelObjectSecurity(IntPtr handle, int flags, byte[] descriptor);
         static Process Child(string path, string arguments) {
           return Process.Start(new ProcessStartInfo(path, arguments) {
             UseShellExecute = false, CreateNoWindow = true,
             RedirectStandardInput = true, RedirectStandardOutput = true
           });
         }
         static int Main(string[] args) {
           // .NET Framework의 ProcessManager가 켜는 SeDebugPrivilege를 시험 부모와 대기자에서만 끈다.
           try { Process.LeaveDebugMode(); }
           catch (System.ComponentModel.Win32Exception e) {
             if (e.NativeErrorCode != 1300) throw; // ERROR_NOT_ALL_ASSIGNED: 권한 자체가 없음
           }
           Process self = Process.GetCurrentProcess();
           if (args.Length == 1) {
             string sid = WindowsIdentity.GetCurrent().User.Value;
             var dacl = new RawSecurityDescriptor("D:P(D;;0x100;;;WD)(A;;GA;;;SY)(A;;GA;;;" + sid + ")");
             byte[] data = new byte[dacl.BinaryLength];
             dacl.GetBinaryForm(data, 0);
             if (Console.ReadLine() == "deny" && !SetKernelObjectSecurity(self.Handle, 4, data)) return 1;
             Console.WriteLine("READY");
             if (Console.ReadLine() != "ping") return 1;
             Console.WriteLine("pong");
             return 0;
           }
           IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
           if (!AssignProcessToJobObject(job, self.Handle)) return 2;
           using (var worker = Child(self.MainModule.FileName, args[0])) {
             bool deny = args[2] == "deny";
             worker.StandardInput.WriteLine(args[2]);
             if (worker.StandardOutput.ReadLine() != "READY") return 3;
             if (deny && (OpenProcess(0x100, false, worker.Id) != IntPtr.Zero || Marshal.GetLastWin32Error() != 5))
               return 4;
             using (var helper = Child(args[1], "")) {
               helper.StandardInput.NewLine = "\\n";
               helper.StandardInput.WriteLine("BIND " + Console.ReadLine() + " " + self.Id + " " + worker.Id);
               if (!deny) {
                 Console.WriteLine(helper.StandardOutput.ReadLine());
                 helper.StandardInput.WriteLine("CLOSE");
                 Console.WriteLine(helper.StandardOutput.ReadLine());
                 return helper.WaitForExit(3000) ? helper.ExitCode : 5;
               }
               helper.StandardInput.Close();
               if (!helper.WaitForExit(3000) || helper.StandardOutput.ReadToEnd() != "") return 5;
               worker.StandardInput.WriteLine("ping");
               Console.WriteLine(helper.ExitCode + " " + worker.StandardOutput.ReadLine());
               return worker.WaitForExit(3000) ? worker.ExitCode : 6;
             }
           }
         }
       }`,
    )
    const framework = join(String(env.SystemRoot), "Microsoft.NET", "Framework64", "v4.0.30319")
    execFileSync(
      join(framework, "csc.exe"),
      ["/noconfig", "/platform:x64", "/reference:System.dll", `/out:${exe}`, source],
      { cwd: framework, env, windowsHide: true },
    )
    const key = randomBytes(32).toString("hex")
    const allowed = start(exe, marker(key), helper, "allow")
    allowed.child.stdin.end(`${key}\n`)
    expect(await allowed.line()).toMatch(/^BOUND /)
    expect(await allowed.line()).toBe("EMPTY")
    expect(await allowed.closed).toBe(0)
    const owner = start(exe, marker(key), helper, "deny")
    owner.child.stdin.end(`${key}\n`)
    expect(await owner.closed).toBe(0)
    expect(await owner.line()).toBe("1 pong")
    expect(await observe(key)).toBe("EMPTY")
  })
})
