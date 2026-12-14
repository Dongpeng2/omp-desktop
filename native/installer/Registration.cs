using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Principal;
using System.Text;

namespace OmpDesktop
{
    internal static class Registration
    {
        const string Id = Setup.Scope + ".Installed";
#if !FIXTURE
        const string Receipt = "OMPDesktop.Files";
        const int CreateNew = 1;
        const int Access = 0x10000 | 0x2001f; // DELETE | KEY_READ | KEY_WRITE

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern int RegCreateKeyEx(SafeRegistryHandle root, string name, int reserved, string type,
            int options, int access, IntPtr security, out SafeRegistryHandle result, out int disposition);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern int RegOpenKeyEx(SafeRegistryHandle root, string name, int options, int access,
            out SafeRegistryHandle result);
        [DllImport("ntdll.dll")]
        static extern int NtDeleteKey(SafeRegistryHandle key);
        [DllImport("ntdll.dll")]
        static extern int NtQueryKey(SafeRegistryHandle key, int kind, byte[] buffer, int size, out int used);
#endif
        [DllImport("ntdll.dll")]
        static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr[] data, int size, out int used);
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr window);

        // The helper is not a silent command-line installer. Only run from the visible setup parent.
        static bool FromSetup(string value)
        {
            long id;
            if (!long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out id)) return false;
            var window = new IntPtr(id);
            var info = new IntPtr[6];
            uint pid;
            int used;
            return GetWindowThreadProcessId(window, out pid) != 0 && IsWindowVisible(window) &&
                NtQueryInformationProcess(new IntPtr(-1), 0, info, 6 * IntPtr.Size, out used) == 0 &&
                info[5].ToInt64() == pid;
        }

#if !FIXTURE
        static RegistryKey RegistrationKey()
        {
            const string name = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + Id;
            SafeRegistryHandle handle;
            using (var current = Registry.CurrentUser.Handle)
            {
#if REMOVE
                // Open the leaf itself, never follow a registry link for deletion.
                if (RegOpenKeyEx(current, name, 8, Access, out handle) != 0) throw new IOException();
#else
                int disposition;
                if (RegCreateKeyEx(current, name, 0, null, 0, Access, IntPtr.Zero, out handle, out disposition) != 0)
                    throw new IOException();
                if (disposition != CreateNew) { handle.Dispose(); throw new IOException(); }
#endif
            }
            var buffer = new byte[2048];
            int used;
            var expected = @"\REGISTRY\USER\" + WindowsIdentity.GetCurrent().User.Value + "\\" + name;
            if (NtQueryKey(handle, 3, buffer, buffer.Length, out used) != 0 || used < 4 ||
                !String.Equals(expected, Encoding.Unicode.GetString(buffer, 4, used - 4), StringComparison.OrdinalIgnoreCase))
            {
                handle.Dispose();
                throw new IOException();
            }
            return RegistryKey.FromHandle(handle, RegistryView.Registry64);
        }
#endif

        static void Change(string local, string root)
        {
#if FIXTURE
            string menu = Path.Combine(local, "Links");
            string receipt = Path.Combine(local, Id + ".receipt");
            const string name = Setup.Scope;
#else
            string menu = Environment.GetFolderPath(Environment.SpecialFolder.Programs,
                Environment.SpecialFolderOption.DoNotVerify);
            const string name = "OMP Desktop";
#endif
            string shortcut = Path.Combine(menu, name + ".lnk");
            string versions = Path.Combine(root, "versions");
            string first = Path.Combine(versions, Setup.Version);
            string launcher = Path.Combine(first, "OMP-Desktop-" + Setup.Version + "-Installed-x64.exe");
            string uninstaller = Path.Combine(root, "Uninstall.exe");
#if !FIXTURE
            var values = new Dictionary<string, object> {
                { "DisplayName", name }, { "DisplayVersion", Setup.Version }, { "InstallLocation", root },
                { "DisplayIcon", "\"" + launcher + "\",0" }, { "UninstallString", "\"" + uninstaller + "\"" },
                { "NoModify", 1 }, { "NoRepair", 1 }
            };
#endif
            using (var files = new Files())
            {
                files.Pin(local);
#if REMOVE
                files.Pin(menu);
                files.Pin(Path.Combine(local, "Programs"));
                Action<string[], Action> remove = (ids, unregister) => {
                    if (ids == null || ids.Length != 6 || !ids[3].EndsWith(":" + Setup.Digest, StringComparison.Ordinal))
                        throw new IOException();
                    files.Owned(root, ids[0]);
                    files.Owned(versions, ids[1]);
                    files.Owned(first, ids[2]);
                    files.Forget(launcher, ids[3]);
                    files.Forget(shortcut, ids[4]);
                    files.Forget(uninstaller, ids[5]);
                    files.Commit(unregister);
                };
#if FIXTURE
                var recorded = files.ForRemoval(receipt);
                if (recorded.Length > 1024) throw new IOException();
                var reader = new StreamReader(recorded, new UTF8Encoding(false, true), false);
                remove(reader.ReadToEnd().Split('\n'), null);
#else
                using (var key = RegistrationKey())
                {
                    if (key.SubKeyCount != 0 || key.ValueCount != values.Count + 1) throw new IOException();
                    foreach (var pair in values)
                        if (!Object.Equals(key.GetValue(pair.Key, null, RegistryValueOptions.DoNotExpandEnvironmentNames),
                            pair.Value)) throw new IOException();
                    remove(key.GetValue(Receipt) as string[], () => {
                        if (NtDeleteKey(key.Handle) != 0) throw new IOException();
                    });
                }
#endif
                files.RemoveEmpty(first, versions, root);
#else
#if FIXTURE
                files.Reserve(menu, true);
#else
                files.Pin(menu);
#endif
                string staging = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                files.Pin(staging);
                var removal = files.Read(Path.Combine(staging, "Uninstall.exe"));
                files.Reserve(Path.Combine(local, "Programs"), true);
                string rootId = files.Reserve(root);
                string versionsId = files.Reserve(versions);
                string firstId = files.Reserve(first);
                string launchId;
                using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream("launcher"))
                    launchId = files.Publish(launcher, input, Setup.Digest);
                string shortcutId;
                using (var link = Shortcut.Create(launcher, Id)) shortcutId = files.Publish(shortcut, link);
                string uninstallId = files.Publish(uninstaller, removal);
                var ids = new[] { rootId, versionsId, firstId, launchId, shortcutId, uninstallId };
#if FIXTURE
                using (var data = new MemoryStream(Encoding.UTF8.GetBytes(String.Join("\n", ids)), false))
                    files.Publish(receipt, data);
#else
                using (var key = RegistrationKey())
                {
                    bool saved = false;
                    try
                    {
                        foreach (var pair in values) key.SetValue(pair.Key, pair.Value);
                        key.SetValue(Receipt, ids);
                        key.Flush();
                        saved = true;
                    }
                    finally
                    {
                        if (!saved && NtDeleteKey(key.Handle) != 0) throw new IOException();
                    }
                }
#endif
                files.Commit();
#endif
            }
        }

        [STAThread]
        static int Main(string[] args)
        {
            try
            {
                if (args.Length != 2 || !FromSetup(args[0]) ||
                    new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) return 2;
#if FIXTURE
                string local = Setup.TestRoot;
#else
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData,
                    Environment.SpecialFolderOption.DoNotVerify);
#endif
                string root = Path.Combine(local, "Programs", Setup.Scope);
                if (root != args[1]) return 2;
                Change(local, root);
                return 0;
            }
            catch (IOException) { return 3; }
            catch (SecurityException) { return 4; }
            catch (UnauthorizedAccessException) { return 4; }
            catch (COMException) { return 5; }
            catch (ArgumentException) { return 6; }
        }
    }
}
