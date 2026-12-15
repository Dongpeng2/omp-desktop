using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, IntPtr label, int length,
        out uint serial, out uint maximum, out uint flags, StringBuilder format, int size);
    [DllImport("ntdll.dll")]
    static extern uint NtQueryVolumeInformationFile(SafeFileHandle handle, out IoStatus status, [Out] uint[] info, int size, int kind);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, int size, int flags);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, [Out] uint[] info);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] ulong[] info, int size);

    [DllImport("ntdll.dll")]
    static extern uint NtQueryInformationFile(SafeFileHandle file, out IoStatus status, [Out] byte[] data, int length, int kind);

    static byte[] Permissions(FileStream file)
    {
        var bytes = file.GetAccessControl().GetSecurityDescriptorBinaryForm();
        InheritedAcl(bytes);
        return bytes;
    }

    static RawAcl InheritedAcl(byte[] bytes)
    {
        var security = new RawSecurityDescriptor(bytes, 0);
        var acl = security.DiscretionaryAcl;
        using (var identity = WindowsIdentity.GetCurrent())
            Require(security.Owner == identity.Owner && security.Group != null, "unsupported");
        Require(acl != null && acl.Count > 0 && (security.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0, "unsupported");
        foreach (GenericAce ace in acl) Require(ace.IsInherited, "unsupported");
        return acl;
    }

    static void PlainData(SafeFileHandle file)
    {
        IoStatus io;
        var data = new byte[40];
        // FILE_EA_INFORMATION, then a single unnamed FILE_STREAM_INFORMATION record.
        Require(NtQueryInformationFile(file, out io, data, 4, 7) == 0 && BitConverter.ToUInt32(data, 0) == 0, "unsupported");
        Require(NtQueryInformationFile(file, out io, data, data.Length, 22) == 0 &&
            BitConverter.ToUInt32(data, 0) == 0 && BitConverter.ToUInt32(data, 4) == 14 &&
            Encoding.Unicode.GetString(data, 24, 14) == "::$DATA", "unsupported");
    }

    static ulong LocalVolume(SafeFileHandle root)
    {
        IoStatus status;
        var device = new uint[2];
        CheckStatus(NtQueryVolumeInformationFile(root, out status, device, 8, 4)); // FileFsDeviceInformation
        Require(device[0] == 7 && (device[1] & 0x10) == 0, "unsupported"); // local disk only
        uint serial, maximum, flags;
        var format = new StringBuilder(32);
        Require(GetVolumeInformationByHandleW(root, IntPtr.Zero, 0, out serial, out maximum, out flags,
            format, format.Capacity) && format.ToString() == "NTFS", "unsupported");
        var id = new ulong[3];
        Require(GetFileInformationByHandleEx(root, 18, id, 24) && (uint)id[0] == serial, "unsupported");
        return id[0];
    }

    static void CheckDirectory(SafeFileHandle handle)
    {
        var flags = new ulong[1];
        Require(GetFileInformationByHandleEx(handle, 9, flags, 8) && (flags[0] & 0x410) == 0x10, "unsupported");
        Require(GetFileInformationByHandleEx(handle, 23, flags, 4) && (uint)flags[0] == 0, "unsupported");
    }

    static string Check(SafeFileHandle handle, string expected, ulong volume, uint[] fileInfo = null)
    {
        return Check(handle, expected, volume, fileInfo, false);
    }

    static string Check(SafeFileHandle handle, string expected, ulong volume, uint[] fileInfo, bool reuseLoose)
    {
        bool directory = fileInfo == null;
        var info = fileInfo ?? new uint[13]; // BY_HANDLE_FILE_INFORMATION
        var id = new ulong[3]; // FILE_ID_INFO
        Require(GetFileInformationByHandle(handle, info) && GetFileInformationByHandleEx(handle, 18, id, 24), "io");
        Require(id[0] == volume && info[7] == (uint)volume && id[2] == 0 && id[1] != 0 &&
            id[1] == (((ulong)info[11] << 32) | info[12]), "unsupported");
        if (directory) CheckDirectory(handle);
        else
        {
            uint allowed = 0x20a0u;
#if INDEX_PROBE
            if (reuseLoose) allowed |= 1; // FILE_ATTRIBUTE_READONLY only for an existing O1 object.
#endif
            Require(info[10] == 1 && (info[0] & ~allowed) == 0, "unsupported");
            PlainData(handle);
        }
        var path = new StringBuilder(expected.Length + 1);
        Require(GetFinalPathNameByHandle(handle, path, path.Capacity, 0) == expected.Length && path.ToString() == expected, "denied");
        return info[7].ToString(CultureInfo.InvariantCulture) + ":" + id[1].ToString(CultureInfo.InvariantCulture);
    }
}
