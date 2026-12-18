using System;
using System.Globalization;
using System.Management;

class SessionProcessIds {
  static int Main(string[] args) {
    uint parent;
    if (args.Length != 1 || !uint.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out parent) || parent == 0) return 2;
    try {
      using (var search = new ManagementObjectSearcher(
        "SELECT ProcessId FROM Win32_Process WHERE ParentProcessId=" + parent.ToString(CultureInfo.InvariantCulture) + " AND Name='omp.exe'"))
      using (var rows = search.Get()) {
        foreach (ManagementObject row in rows) {
          using (row) Console.WriteLine(((uint)row["ProcessId"]).ToString(CultureInfo.InvariantCulture));
        }
      }
      return 0;
    } catch {
      return 1;
    }
  }
}
